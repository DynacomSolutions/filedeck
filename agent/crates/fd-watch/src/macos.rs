//! macOS: FSEvents with file events (one stream per volume), DiskArbitration for mounts and unmounts.
//!
//! Only the system calls are here. What an event means is decided in `core.rs`. Nothing polls: the callbacks of FSEvents and
//! DiskArbitration run on dispatch queues, copy what they got and hand it to one worker thread that waits on a channel.

use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::os::unix::fs::MetadataExt;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;

use crate::core::{Core, StreamSpec, VolumeCtx};
use crate::flags::RawEvent;
use crate::model::{Sink, WatchConfig};

type CFAllocatorRef = *const c_void;
type CFArrayRef = *const c_void;
type CFStringRef = *const c_void;
type CFUUIDRef = *const c_void;
type CFTypeRef = *const c_void;
type FSEventStreamRef = *mut c_void;
type DispatchQueue = *mut c_void;
type DASessionRef = *mut c_void;

#[repr(C)]
struct FSEventStreamContext {
    version: isize,
    info: *mut c_void,
    retain: Option<extern "C" fn(*const c_void) -> *const c_void>,
    release: Option<extern "C" fn(*const c_void)>,
    copy_description: Option<extern "C" fn(*const c_void) -> CFStringRef>,
}

type FSEventStreamCallback = extern "C" fn(
    stream: *const c_void,
    info: *mut c_void,
    num_events: usize,
    event_paths: *mut c_void,
    event_flags: *const u32,
    event_ids: *const u64,
);

#[cfg_attr(target_os = "macos", link(name = "CoreServices", kind = "framework"))]
unsafe extern "C" {
    fn FSEventStreamCreate(
        allocator: CFAllocatorRef,
        callback: FSEventStreamCallback,
        context: *const FSEventStreamContext,
        paths: CFArrayRef,
        since_when: u64,
        latency: f64,
        flags: u32,
    ) -> FSEventStreamRef;
    fn FSEventStreamSetDispatchQueue(stream: FSEventStreamRef, queue: DispatchQueue);
    fn FSEventStreamStart(stream: FSEventStreamRef) -> u8;
    fn FSEventStreamStop(stream: FSEventStreamRef);
    fn FSEventStreamInvalidate(stream: FSEventStreamRef);
    fn FSEventStreamRelease(stream: FSEventStreamRef);
    fn FSEventsGetCurrentEventId() -> u64;
    fn FSEventsCopyUUIDForDevice(dev: i32) -> CFUUIDRef;
}

#[cfg_attr(target_os = "macos", link(name = "CoreFoundation", kind = "framework"))]
unsafe extern "C" {
    static kCFTypeArrayCallBacks: [u8; 0];
    fn CFArrayCreate(
        allocator: CFAllocatorRef,
        values: *const *const c_void,
        count: isize,
        callbacks: *const c_void,
    ) -> CFArrayRef;
    fn CFStringCreateWithCString(
        allocator: CFAllocatorRef,
        cstr: *const c_char,
        encoding: u32,
    ) -> CFStringRef;
    fn CFRelease(cf: CFTypeRef);
    fn CFUUIDCreateString(allocator: CFAllocatorRef, uuid: CFUUIDRef) -> CFStringRef;
    fn CFStringGetCString(s: CFStringRef, buf: *mut c_char, size: isize, encoding: u32) -> u8;
}

#[cfg_attr(
    target_os = "macos",
    link(name = "DiskArbitration", kind = "framework")
)]
unsafe extern "C" {
    fn DASessionCreate(allocator: CFAllocatorRef) -> DASessionRef;
    fn DASessionSetDispatchQueue(session: DASessionRef, queue: DispatchQueue);
    fn DARegisterDiskAppearedCallback(
        session: DASessionRef,
        matching: *const c_void,
        callback: extern "C" fn(*const c_void, *mut c_void),
        context: *mut c_void,
    );
    fn DARegisterDiskDisappearedCallback(
        session: DASessionRef,
        matching: *const c_void,
        callback: extern "C" fn(*const c_void, *mut c_void),
        context: *mut c_void,
    );
    fn DARegisterDiskDescriptionChangedCallback(
        session: DASessionRef,
        matching: *const c_void,
        watch: CFArrayRef,
        callback: extern "C" fn(*const c_void, CFArrayRef, *mut c_void),
        context: *mut c_void,
    );
}

unsafe extern "C" {
    fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> DispatchQueue;
    fn dispatch_release(object: *mut c_void);
    fn dispatch_sync_f(
        queue: DispatchQueue,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}

const UTF8: u32 = 0x0800_0100;
const SINCE_NOW: u64 = u64::MAX;
/// NoDefer | WatchRoot | FileEvents
const CREATE_FLAGS: u32 = 0x2 | 0x4 | 0x10;
const LATENCY_SECONDS: f64 = 0.05;

enum Msg {
    Events(String, Vec<RawEvent>),
    Mounts,
    Stop,
}

struct StreamCtx {
    key: String,
    tx: Sender<Msg>,
}

extern "C" fn on_events(
    _stream: *const c_void,
    info: *mut c_void,
    n: usize,
    paths: *mut c_void,
    flags: *const u32,
    ids: *const u64,
) {
    // SAFETY: `info` is the `StreamCtx` this stream was made with; it lives until the stream is stopped and its queue drained.
    // The arrays hold `n` entries for the length of the call (no UseCFTypes flag: the paths are C strings).
    let ctx = unsafe { &*info.cast::<StreamCtx>() };
    let paths = paths.cast::<*const c_char>();
    let mut v = Vec::with_capacity(n);
    for i in 0..n {
        // SAFETY: see above.
        let (p, f, id) = unsafe {
            let c = *paths.add(i);
            let p = if c.is_null() {
                String::new()
            } else {
                CStr::from_ptr(c).to_string_lossy().into_owned()
            };
            (p, *flags.add(i), *ids.add(i))
        };
        v.push(RawEvent {
            path: p,
            flags: f,
            id,
        });
    }
    let _ = ctx.tx.send(Msg::Events(ctx.key.clone(), v));
}

extern "C" fn on_disk(_disk: *const c_void, ctx: *mut c_void) {
    // SAFETY: `ctx` is the `Sender` boxed in `start`; it lives until the session is released.
    let tx = unsafe { &*ctx.cast::<Sender<Msg>>() };
    let _ = tx.send(Msg::Mounts);
}

extern "C" fn on_disk_changed(_disk: *const c_void, _keys: CFArrayRef, ctx: *mut c_void) {
    on_disk(std::ptr::null(), ctx);
}

extern "C" fn nothing(_: *mut c_void) {}

struct Stream {
    stream: FSEventStreamRef,
    queue: DispatchQueue,
    ctx: *mut StreamCtx,
}

// SAFETY: the handles are used by the worker thread only; FSEvents and dispatch objects may be released from any thread.
unsafe impl Send for Stream {}

impl Stream {
    fn stop(self) {
        // SAFETY: the stream, queue and context are the ones `start_stream` made, and each is released once.
        unsafe {
            FSEventStreamStop(self.stream);
            FSEventStreamInvalidate(self.stream);
            FSEventStreamRelease(self.stream);
            // a callback that is running finishes before this returns
            dispatch_sync_f(self.queue, std::ptr::null_mut(), nothing);
            dispatch_release(self.queue);
            drop(Box::from_raw(self.ctx));
        }
    }
}

fn cf_string(s: &str) -> Option<CFStringRef> {
    let c = CString::new(s).ok()?;
    // SAFETY: `c` is a valid C string for the call.
    let r = unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8) };
    (!r.is_null()).then_some(r)
}

fn cf_array_of(s: CFStringRef) -> CFArrayRef {
    let items = [s];
    // SAFETY: one valid CFString; the array retains it (kCFTypeArrayCallBacks).
    unsafe {
        CFArrayCreate(
            std::ptr::null(),
            items.as_ptr(),
            1,
            kCFTypeArrayCallBacks.as_ptr().cast(),
        )
    }
}

fn device_of(path: &str) -> Option<i32> {
    let m = std::fs::metadata(path).ok()?;
    #[allow(clippy::cast_possible_truncation)]
    Some(m.dev() as i32)
}

fn volume_uuid(dev: i32) -> Option<String> {
    // SAFETY: plain calls; every object that was copied is released.
    unsafe {
        let u = FSEventsCopyUUIDForDevice(dev);
        if u.is_null() {
            return None;
        }
        let s = CFUUIDCreateString(std::ptr::null(), u);
        CFRelease(u);
        if s.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 64];
        let ok = CFStringGetCString(s, buf.as_mut_ptr(), 64, UTF8) != 0;
        CFRelease(s);
        ok.then(|| CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned())
    }
}

fn start_stream(path: &str, since: Option<u64>, tx: &Sender<Msg>) -> Result<Stream, String> {
    let name = cf_string(path).ok_or("the path has a NUL byte")?;
    let paths = cf_array_of(name);
    let ctx = Box::into_raw(Box::new(StreamCtx {
        key: path.to_owned(),
        tx: tx.clone(),
    }));
    let context = FSEventStreamContext {
        version: 0,
        info: ctx.cast(),
        retain: None,
        release: None,
        copy_description: None,
    };
    let label = CString::new("dev.dynacom.filedeck.fsevents").map_err(|e| e.to_string())?;
    // SAFETY: every pointer is valid for its call; the context is copied by FSEvents, `info` outlives the stream (see `Stream::stop`).
    unsafe {
        let stream = FSEventStreamCreate(
            std::ptr::null(),
            on_events,
            &raw const context,
            paths,
            since.unwrap_or(SINCE_NOW),
            LATENCY_SECONDS,
            CREATE_FLAGS,
        );
        CFRelease(paths);
        CFRelease(name);
        if stream.is_null() {
            drop(Box::from_raw(ctx));
            return Err("FSEventStreamCreate failed".into());
        }
        let queue = dispatch_queue_create(label.as_ptr(), std::ptr::null());
        FSEventStreamSetDispatchQueue(stream, queue);
        if FSEventStreamStart(stream) == 0 {
            FSEventStreamInvalidate(stream);
            FSEventStreamRelease(stream);
            dispatch_release(queue);
            drop(Box::from_raw(ctx));
            return Err("FSEventStreamStart failed".into());
        }
        Ok(Stream { stream, queue, ctx })
    }
}

struct Worker {
    core: Arc<Core>,
    cfg: WatchConfig,
    tx: Sender<Msg>,
    streams: HashMap<String, Stream>,
}

impl Worker {
    fn reconcile(&mut self) {
        let mounts = fd_fs::mount_entries(&self.cfg.root, &self.cfg.mounts);
        let plan = self.core.plan(&mounts);
        for key in &plan.remove {
            if let Some(s) = self.streams.remove(key) {
                s.stop();
            }
            self.core.volume_gone(key, "the volume was unmounted");
        }
        for spec in &plan.add {
            self.add(spec);
        }
        self.core.started();
        self.core.mount_changed();
    }

    fn add(&mut self, spec: &StreamSpec) {
        let Some(dev) = device_of(&spec.path) else {
            self.core.volume_failed(spec, "the folder is not there");
            return;
        };
        let uuid = volume_uuid(dev);
        let ctx = VolumeCtx {
            key: spec.path.clone(),
            uuid,
            // SAFETY: plain call.
            current_id: unsafe { FSEventsGetCurrentEventId() },
            // the age of the saved id is checked in `Core` (the system keeps its log for days, not weeks)
            log_reaches: true,
        };
        let since = self.core.volume_starting(spec, &ctx);
        match start_stream(&spec.path, since, &self.tx) {
            Ok(s) => {
                self.streams.insert(spec.path.clone(), s);
            }
            Err(e) => self.core.volume_failed(spec, &e),
        }
    }

    fn run(mut self, rx: &Receiver<Msg>, ready: &Sender<()>) {
        let mut first = true;
        let mut remount = true;
        loop {
            if !first || !remount {
                match rx.recv() {
                    Ok(Msg::Stop) | Err(_) => break,
                    Ok(m) => remount |= self.take(m),
                }
            }
            // what else is waiting is handled before the mount table is read once
            let mut stop = false;
            while let Ok(m) = rx.try_recv() {
                if matches!(m, Msg::Stop) {
                    stop = true;
                    break;
                }
                remount |= self.take(m);
            }
            if stop {
                break;
            }
            if remount {
                remount = false;
                self.reconcile();
                if first {
                    first = false;
                    let _ = ready.send(());
                }
            }
        }
        for (_, s) in self.streams.drain() {
            s.stop();
        }
        self.core.stop();
    }

    fn take(&self, m: Msg) -> bool {
        match m {
            Msg::Events(key, evs) => self.core.handle(&key, &evs),
            Msg::Mounts => true,
            Msg::Stop => false,
        }
    }
}

pub struct Watcher {
    tx: Sender<Msg>,
    join: Option<JoinHandle<()>>,
    session: DASessionRef,
    da_queue: DispatchQueue,
    da_ctx: *mut Sender<Msg>,
}

// SAFETY: the raw pointers are only touched in `stop`, which takes the watcher by value.
unsafe impl Send for Watcher {}

impl Watcher {
    /// Start the watcher: one stream for each volume the mount table asks for. Returns when every stream is started.
    pub fn start(
        cfg: WatchConfig,
        root_real: &str,
        epoch: i64,
        sink: Arc<dyn Sink>,
    ) -> Result<(Self, Arc<Core>), String> {
        let core = Core::new(cfg.clone(), root_real, epoch, sink);
        let (tx, rx) = mpsc::channel::<Msg>();
        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let worker = Worker {
            core: Arc::clone(&core),
            cfg,
            tx: tx.clone(),
            streams: HashMap::new(),
        };
        let join = std::thread::Builder::new()
            .name("fd-watch".into())
            .spawn(move || worker.run(&rx, &ready_tx))
            .map_err(|e| e.to_string())?;
        // mounts and unmounts: DiskArbitration tells, nothing polls
        let da_ctx = Box::into_raw(Box::new(tx.clone()));
        let label =
            CString::new("dev.dynacom.filedeck.diskarbitration").map_err(|e| e.to_string())?;
        let watch_key = cf_string("DAVolumePath").ok_or("no string")?;
        let watch = cf_array_of(watch_key);
        // SAFETY: valid objects; the callbacks only use `da_ctx`, which lives until `stop`.
        let (session, da_queue) = unsafe {
            let session = DASessionCreate(std::ptr::null());
            let queue = dispatch_queue_create(label.as_ptr(), std::ptr::null());
            if !session.is_null() {
                DARegisterDiskAppearedCallback(session, std::ptr::null(), on_disk, da_ctx.cast());
                DARegisterDiskDisappearedCallback(
                    session,
                    std::ptr::null(),
                    on_disk,
                    da_ctx.cast(),
                );
                DARegisterDiskDescriptionChangedCallback(
                    session,
                    std::ptr::null(),
                    watch,
                    on_disk_changed,
                    da_ctx.cast(),
                );
                DASessionSetDispatchQueue(session, queue);
            }
            CFRelease(watch);
            CFRelease(watch_key);
            (session, queue)
        };
        ready_rx
            .recv()
            .map_err(|_| "the watcher thread ended before it started".to_owned())?;
        Ok((
            Self {
                tx,
                join: Some(join),
                session,
                da_queue,
                da_ctx,
            },
            core,
        ))
    }

    /// Stop every stream and the mount callbacks. Returns when the worker thread has ended.
    pub fn stop(mut self) {
        // SAFETY: the session, queue and context are the ones `start` made, each released once; no callback runs after the queue is cleared.
        unsafe {
            if !self.session.is_null() {
                DASessionSetDispatchQueue(self.session, std::ptr::null_mut());
                dispatch_sync_f(self.da_queue, std::ptr::null_mut(), nothing);
                CFRelease(self.session);
            }
            dispatch_release(self.da_queue);
            drop(Box::from_raw(self.da_ctx));
        }
        let _ = self.tx.send(Msg::Stop);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}
