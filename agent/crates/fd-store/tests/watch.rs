//! The change watcher's side of the store: pending folders, the re-read of one folder, the saved event ids and the "vouched" test.
//! A fake watcher stands in for the kernel: it covers everything, and the test says what changed.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use fd_store::{Ctl, Options, PENDING_IDLE, PendingItem, SavedId, Store, WatchView, now_ms};

struct Tmp(PathBuf);
impl Tmp {
    fn new(name: &str) -> Self {
        let d = std::env::temp_dir().join(format!("fd-store-watch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        Self(fs::canonicalize(d).unwrap())
    }
    fn root(&self) -> PathBuf {
        let r = self.0.join("root");
        fs::create_dir_all(&r).unwrap();
        r
    }
    fn db(&self) -> PathBuf {
        self.0.join("state/sizes-t.db")
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Fake {
    since: i64,
    quiet: AtomicBool,
    chain: Option<i64>,
}

impl WatchView for Fake {
    fn covers(&self, _: &str) -> bool {
        true
    }
    fn quiet(&self, _: &str) -> bool {
        self.quiet.load(Ordering::SeqCst)
    }
    fn watched_since(&self) -> i64 {
        self.since
    }
    fn chain_min(&self) -> Option<i64> {
        self.chain
    }
}

fn write(p: &Path, n: usize) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, vec![b'x'; n]).unwrap();
}

fn watched(t: &Tmp) -> (Store, Arc<Fake>) {
    let s = Store::open(Some(&t.db()), Options::new(t.root().to_str().unwrap())).unwrap();
    let f = Arc::new(Fake {
        since: now_ms(),
        quiet: AtomicBool::new(true),
        chain: None,
    });
    s.set_watch(f.clone());
    std::thread::sleep(std::time::Duration::from_millis(5));
    (s, f)
}

fn scan(s: &Store, p: &str, fresh: bool) {
    s.scan_read(p, &Ctl::default(), fresh, now_ms()).unwrap();
}

fn bytes(s: &Store, p: &str) -> i64 {
    s.get(p).unwrap().unwrap().tot.bytes
}

fn note(s: &Store, path: &str) {
    s.note_pending(
        &[PendingItem {
            path: path.into(),
            due_at: now_ms() - 1,
            modify: false,
        }],
        100,
        &[],
    )
    .unwrap();
}

fn apply_due(s: &Store) {
    let got = s.take_due(now_ms(), 100, 100, 1).unwrap().unwrap();
    for p in &got {
        s.apply_changed(p, &Ctl::default()).unwrap();
    }
    s.note_ran(
        &got.iter()
            .map(|p| (p.clone(), now_ms(), false))
            .collect::<Vec<_>>(),
        100,
    )
    .unwrap();
}

#[test]
fn a_full_walk_under_a_ready_watcher_vouches_and_a_change_unvouches_until_it_is_applied() {
    let t = Tmp::new("vouch");
    let r = t.root();
    write(&r.join("t/a/f1"), 5);
    write(&r.join("t/b/f2"), 7);
    let (s, _f) = watched(&t);
    assert!(!s.vouches("/t"), "nothing is stored yet");
    scan(&s, "/", false);
    assert!(s.vouches("/t"));
    assert!(s.vouches("/"));
    assert_eq!(bytes(&s, "/t"), 12);

    // a change: noted by the watcher, not yet applied
    write(&r.join("t/a/f3"), 100);
    note(&s, "/t/a");
    assert!(!s.vouches("/t/a"), "pending on the folder");
    assert!(!s.vouches("/t"), "pending below it");
    assert!(!s.vouches("/"), "pending below it");
    assert!(s.vouches("/t/b"), "a sibling is not affected");
    assert!(s.changes_waiting("/t"));

    apply_due(&s);
    assert!(!s.changes_waiting("/t"));
    assert!(s.vouches("/t/a"));
    assert!(s.vouches("/t"));
    assert_eq!(bytes(&s, "/t/a"), 105);
    assert_eq!(bytes(&s, "/t"), 112, "the change was rolled up the chain");
    assert_eq!(bytes(&s, "/"), 112);
}

#[test]
fn the_watcher_holding_a_change_makes_a_folder_not_quiet() {
    let t = Tmp::new("quiet");
    write(&t.root().join("t/f"), 3);
    let (s, f) = watched(&t);
    scan(&s, "/", false);
    assert!(s.vouches("/t"));
    f.quiet.store(false, Ordering::SeqCst);
    assert!(!s.vouches("/t"));
    f.quiet.store(true, Ordering::SeqCst);
    assert!(s.vouches("/t"));
}

#[test]
fn a_new_folder_a_removed_folder_and_a_removed_tree_are_applied() {
    let t = Tmp::new("shape");
    let r = t.root();
    write(&r.join("t/keep/f"), 10);
    write(&r.join("t/gone/deep/f"), 20);
    let (s, _f) = watched(&t);
    scan(&s, "/", false);
    assert_eq!(bytes(&s, "/t"), 30);

    write(&r.join("t/new/deep/g"), 40);
    fs::remove_dir_all(r.join("t/gone")).unwrap();
    note(&s, "/t");
    apply_due(&s);
    assert_eq!(bytes(&s, "/t"), 50);
    assert!(s.get("/t/gone").unwrap().is_none());
    assert!(s.get("/t/gone/deep").unwrap().is_none());
    assert_eq!(bytes(&s, "/t/new"), 40, "a new child folder was walked");
    assert!(s.vouches("/t"));

    // the folder named by the event is itself gone: its parent is re-read
    write(&r.join("t/x/y/f"), 1);
    note(&s, "/t");
    apply_due(&s);
    fs::remove_dir_all(r.join("t/x")).unwrap();
    note(&s, "/t/x/y");
    apply_due(&s);
    assert_eq!(bytes(&s, "/t"), 50);
}

#[test]
fn a_stale_mark_unvouches_only_that_subtree_until_it_is_walked_again() {
    let t = Tmp::new("stale");
    let r = t.root();
    write(&r.join("t/a/f"), 5);
    write(&r.join("t/b/f"), 5);
    let (s, _f) = watched(&t);
    scan(&s, "/", false);
    assert!(s.vouches("/t/a") && s.vouches("/t/b"));
    s.mark_stale("/t/a", None);
    assert!(!s.vouches("/t/a"));
    assert!(!s.vouches("/t"), "a mark below counts");
    assert!(!s.vouches("/"));
    // a walk of the marked subtree alone re-verifies it: the mark is spent, the change is rolled up, and the folders above are vouched again
    scan(&s, "/t/a", false);
    assert!(s.vouches("/t/a"));
    assert!(s.vouches("/t"));
    assert!(s.vouches("/"));
    // a mark on a folder that is not walked again keeps the chain above it unvouched
    s.mark_stale("/t/b", None);
    assert!(!s.vouches("/t/b") && !s.vouches("/t") && s.vouches("/t/a"));
}

#[test]
fn an_automatic_walk_keeps_marks_below_same_device_mounts() {
    use fd_fs::{FillMountPolicy, MountSource};
    use fd_store::{FillResume, FillScan};
    let t = Tmp::new("mount-marks");
    let r = t.root();
    write(&r.join("t/mount/child/file"), 5);
    write(&r.join("t/other/file"), 7);
    let (s, _) = watched(&t);
    scan(&s, "/t/mount/child", true);
    assert!(s.vouches("/t/mount/child"));
    let old = s.get("/t/mount/child").unwrap().unwrap().scanned_at;
    s.mark_stale("/t/mount/child", None);
    s.mark_stale("/t/other", None);
    let table = t.0.join("mounts");
    fs::write(
        t.0.join("mountinfo"),
        concat!(
            "1 0 8:1 / /t rw - btrfs /dev/data rw\n",
            "2 1 8:1 /somewhere /t/mount rw - btrfs /dev/data rw\n",
        ),
    )
    .unwrap();
    let policy =
        FillMountPolicy::read(r.to_str().unwrap(), &MountSource { table: Some(table) }, "");
    assert!(
        policy
            .directory(r.to_str().unwrap(), "/t/other")
            .unwrap()
            .is_some()
    );
    let result = s
        .scan_fill(
            "/t",
            &Ctl::default(),
            FillScan {
                policy: &policy,
                expected: policy.mount("/t"),
                coverage_start: None,
                repair: None,
                foreground_running: &|| false,
                resume: &mut FillResume::default(),
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(result.res.bytes, 7);
    assert!(s.marked_since("/t/mount/child", old));
    assert!(!s.marked_since("/t/other", old));
    assert!(!s.vouches("/t"));
    assert!(!s.vouches("/t/other"));
    assert!(!s.vouches("/t/mount/child"));
}

#[test]
fn a_walk_deadline_fails_before_it_can_publish_a_result() {
    let t = Tmp::new("walk-deadline");
    write(&t.root().join("tree/file"), 5);
    let mut options = Options::new(t.root().to_str().unwrap());
    options.walk_timeout = std::time::Duration::ZERO;
    let s = Store::open(Some(&t.db()), options).unwrap();
    let err = s
        .scan_read("/tree", &Ctl::default(), true, 0)
        .err()
        .unwrap();
    assert_eq!(err.status_code(), 504);
    assert!(err.client_message().contains("time limit"));
    assert!(s.tree_top("/tree").unwrap().is_none());
}

#[test]
fn rows_older_than_the_watcher_are_not_trusted() {
    let t = Tmp::new("old");
    write(&t.root().join("t/f"), 5);
    let s = Store::open(Some(&t.db()), Options::new(t.root().to_str().unwrap())).unwrap();
    scan(&s, "/", false); // before any watcher
    let f = Arc::new(Fake {
        since: now_ms() + 1,
        quiet: AtomicBool::new(true),
        chain: None,
    });
    s.set_watch(f);
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert!(
        !s.vouches("/t"),
        "the walk began before the watcher was ready"
    );
    let out = s.scan_read("/", &Ctl::default(), false, now_ms()).unwrap();
    assert!(
        out.untrusted,
        "rows reused on their age under a watcher cannot vouch"
    );
    assert!(!s.vouches("/t"));
    let out = s.scan_read("/", &Ctl::default(), true, now_ms()).unwrap();
    assert!(!out.untrusted);
    assert!(s.vouches("/t"));
}

#[test]
fn pending_rows_are_durable_a_second_change_keeps_the_earlier_due_time_and_modify_waits() {
    let t = Tmp::new("pending");
    write(&t.root().join("t/f"), 1);
    let (s, _f) = watched(&t);
    assert_eq!(s.next_due().unwrap(), None);
    let item = |p: &str, due: i64, modify: bool| PendingItem {
        path: p.into(),
        due_at: due,
        modify,
    };
    let now = now_ms();
    s.note_pending(&[item("/t", now + 5000, false)], 30_000, &[])
        .unwrap();
    s.note_pending(&[item("/t", now + 9000, false)], 30_000, &[])
        .unwrap();
    assert_eq!(
        s.next_due().unwrap(),
        Some(now + 5000),
        "the earlier due time stays"
    );
    s.note_pending(&[item("/t", now + 1000, false)], 30_000, &[])
        .unwrap();
    assert_eq!(s.next_due().unwrap(), Some(now + 1000));
    assert!(
        s.take_due(now, 10, 30_000, 1000)
            .unwrap()
            .unwrap()
            .is_empty(),
        "not due yet"
    );
    let got = s.take_due(now + 2000, 10, 30_000, 1000).unwrap().unwrap();
    assert_eq!(got, ["/t"]);
    assert!(s.changes_waiting("/t"), "taken and not yet applied");
    s.note_ran(&[("/t".into(), now + 2500, false)], 30_000)
        .unwrap();
    assert!(!s.changes_waiting("/t") || s.next_due().unwrap().is_none());
    // a modify event waits until modify_ms after the last run
    s.note_pending(&[item("/t", now + 3000, true)], 30_000, &[])
        .unwrap();
    assert_eq!(s.next_due().unwrap(), Some(now + 2500 + 30_000));
    // a settle event is not held back
    s.note_pending(&[item("/t", now + 3500, false)], 30_000, &[])
        .unwrap();
    assert_eq!(s.next_due().unwrap(), Some(now + 3500));
    assert_eq!(PENDING_IDLE, 9_007_199_254_740_991);
}

#[test]
fn a_backlog_that_is_too_old_becomes_dirty_marks_not_a_walk() {
    let t = Tmp::new("backlog");
    write(&t.root().join("t/f"), 1);
    let (s, _f) = watched(&t);
    scan(&s, "/", false);
    assert!(s.vouches("/t"));
    s.note_pending(
        &[PendingItem {
            path: "/t".into(),
            due_at: now_ms() - 10_000_000,
            modify: false,
        }],
        100,
        &[],
    )
    .unwrap();
    assert!(s.take_due(now_ms(), 10, 100, 1).unwrap().is_none());
    assert_eq!(s.next_due().unwrap(), None, "nothing pending any more");
    assert!(
        !s.vouches("/t"),
        "the dirty mark keeps it unvouched until a walk re-reads it"
    );
    scan(&s, "/", false);
    assert!(s.vouches("/t"));
}

#[test]
fn event_ids_are_saved_with_the_pending_rows_and_survive_a_restart() {
    let t = Tmp::new("ids");
    write(&t.root().join("t/f"), 1);
    {
        let (s, _f) = watched(&t);
        s.note_pending(
            &[],
            100,
            &[SavedId {
                volume: "/".into(),
                uuid: "AAAA".into(),
                event_id: 12345,
                at: 0,
            }],
        )
        .unwrap();
        s.save_ids(&[SavedId {
            volume: "/Volumes/x".into(),
            uuid: "BBBB".into(),
            event_id: 7,
            at: 0,
        }])
        .unwrap();
        s.set_meta("watch_since", 42).unwrap();
        s.release();
    }
    let s = Store::open(Some(&t.db()), Options::new(t.root().to_str().unwrap())).unwrap();
    let ids = s.saved_ids().unwrap();
    assert_eq!(ids.len(), 2);
    assert_eq!(
        (
            ids[0].volume.as_str(),
            ids[0].uuid.as_str(),
            ids[0].event_id
        ),
        ("/", "AAAA", 12345)
    );
    assert!(ids[0].at > 0);
    assert_eq!(s.meta("watch_since").unwrap(), Some(42));
    assert_eq!(s.meta("nope").unwrap(), None);
    s.forget_id("/").unwrap();
    assert_eq!(s.saved_ids().unwrap().len(), 1);
}

#[test]
fn a_dead_walk_and_a_taken_folder_are_recovered_at_start() {
    let t = Tmp::new("recover");
    write(&t.root().join("t/f"), 1);
    let (s, _f) = watched(&t);
    scan(&s, "/", false);
    note(&s, "/t");
    let got = s.take_due(now_ms(), 10, 100, 1).unwrap().unwrap();
    assert_eq!(got, ["/t"]);
    // the process dies here: the folder was taken and never noted as run
    s.release();
    drop(s);
    let (s2, _f2) = watched(&t);
    s2.recover().unwrap();
    assert!(!s2.vouches("/t"), "the taken folder is dirty now");
    scan(&s2, "/", true);
    assert!(s2.vouches("/t"));
}

#[test]
fn a_restart_that_the_watcher_replayed_without_a_gap_keeps_the_validation_and_one_that_did_not_does_not()
 {
    let t = Tmp::new("chain");
    write(&t.root().join("t/f"), 4);
    let (since, epoch) = {
        let (s, f) = watched(&t);
        scan(&s, "/", false);
        assert!(s.vouches("/t"));
        let e = s.epoch();
        s.release();
        (f.since, e)
    };
    // the watcher replayed what happened while the agent was away: the chain goes on from the first run
    let s = Store::open(Some(&t.db()), Options::new(t.root().to_str().unwrap())).unwrap();
    s.set_watch(Arc::new(Fake {
        since,
        quiet: AtomicBool::new(true),
        chain: Some(epoch),
    }));
    s.recover().unwrap();
    assert!(s.vouches("/t"), "no walk was needed");
    assert!(s.vouches("/"));
    drop(s);
    // no replay: the watcher is ready now, the old validation does not count
    let s = Store::open(Some(&t.db()), Options::new(t.root().to_str().unwrap())).unwrap();
    s.set_watch(Arc::new(Fake {
        since: now_ms() + 1,
        quiet: AtomicBool::new(true),
        chain: None,
    }));
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert!(!s.vouches("/t"));
}
