import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import type { HelperProc, SpawnHelper } from "./fanwatch.ts";
import { HT, HolderDecoder, kernelDev, type HolderRec } from "./holders-proto.ts";
import { HoldersTable, type HoldKind } from "./holders-table.ts";

/**
 * "Who holds what" on this machine, live. The native helper `filedeck-holders` (server/native, eBPF) sends an event for every way a process comes to
 * hold a file or a folder; `HoldersTable` keeps the table; this class runs the helper, asks it to read a process again when its events may be lost
 * (never on a timer), and answers `GET /api/v1/holders?path=` (holders-routes.ts). See docs/holders.md.
 *
 * Where the helper cannot run (no BPF, no BTF, not allowed, not Linux) the feature says `unavailable` with the reason, and every answer says
 * `proven: false`. It never makes the agent fail.
 */

export type HoldersState = "disabled" | "starting" | "ready" | "unavailable";

export interface HoldersOptions {
  /** the helper program; "" = off */
  helper: string;
  /** the folder that is the machine's root (FILEDECK_ROOT): /proc of the machine is below it */
  root: string;
  ringMb?: number;
  spawn?: SpawnHelper;
  restartMinMs?: number;
  restartMaxMs?: number;
  /** the longest that a question waits for the table to settle (ms, default 8000) */
  settleMs?: number;
  /** a read of one process that gets no answer in this time counts as failed (ms, default 15000) */
  readMs?: number;
  /** mappings are read again for a process whose last read is older than this (ms, default 2000) */
  mapsFreshMs?: number;
  platform?: NodeJS.Platform;
  /** the longest that a question waits for the helper to answer `sync` (ms, default 8000) */
  syncMs?: number;
  /** the filesystems that are not tracked, by `statfs` type (default: the list of the kernel side; a test on an overlay folder sets its own) */
  untrackedFs?: ReadonlyMap<number, string>;
  /** the filesystems where a proof is given, by `statfs` type: those where `stat` gives the kernel's own device number of the superblock (default: the list
   *  below; "any" for a test on a folder of any filesystem) */
  provenFs?: ReadonlyMap<number, string> | "any";
  /** the overlay mounts in other mount namespaces that use a folder of the path as a layer (default: read /proc/<pid>/ns/mnt and /proc/<pid>/mountinfo);
   *  `layers` is every folder that any overlay mount uses (for the lazily unmounted ones, see `lazyOverlay`) */
  foreignMounts?: (virtual: string) => Promise<{ mounts: HolderMount[]; unreadable: number; layers?: string[] }>;
  /** the loop devices and swap files that are in the path (default: /sys/block/loop*, /proc/swaps) */
  kernelHolds?: (virtual: string, roots: ReadonlyArray<{ dev: number; ino: number }>) => Promise<{ mounts: HolderMount[]; unreadable: number }>;
  /** the reasons that stand while a kernel feature is there that holds files without a process (default: read /proc/modules and the mounts) */
  standingReasons?: (ctx: { dev: number; layers: string[] }) => Promise<string[]>;
  log?: (s: string) => void;
}

export interface Holder {
  pid: number;
  comm: string;
  kinds: HoldKind[];
  container?: string;
  pod?: string;
  /** the table guesses: a held file's folders are not all known */
  uncertain?: boolean;
}

export interface HolderMount {
  mountpoint: string;
  fstype: string;
  reason: "mount inside" | "overlay layer" | "loop device" | "swap file" | "file-backed mount" | "zram backing device" | "binfmt_misc interpreter";
}

export interface HoldersAnswer {
  path: string;
  /** true only when the table has no gap that matters: then "no holder" is a proof */
  proven: boolean;
  /** why it is not proven */
  reasons: string[];
  /** anything holds the path: a process, or a mount */
  held: boolean;
  holders: Holder[];
  holdersTruncated?: boolean;
  mounts: HolderMount[];
  feature: { state: HoldersState; reason?: string };
  table: { pids: number; files: number; holds: number };
  at: string;
}

/** The soft hooks of the helper, in the bit order of HELLO.aux (server/native/filedeck-holders.c). Without any of them the table can miss a hold: a missing one makes every answer unproven. */
const SOFT_HOOKS = [
  "__x64_sys_dup3 (dup3)",
  "dup2",
  "security_inode_rename (moves)",
  "chroot_fs_refs (pivot_root)",
  "replace_fd (seccomp addfd)",
  "__scm_send (descriptors in a message)",
  "__ia32_sys_dup3 (32-bit dup3)",
  "__ia32_sys_dup2 (32-bit dup2)",
  "io_uring_register (registered files)",
  "unshare (a file table of its own)",
  "__ia32_sys_unshare (32-bit unshare)",
  "d_move (moves that are not a rename)",
  "close_range (unshare)",
  "__ia32_sys_close_range (32-bit close_range)",
  "dup3 exit (the table after the call)",
  "dup2 exit (the table after the call)",
  "__ia32_sys_dup3 exit",
  "__ia32_sys_dup2 exit",
  "iter/unix (files in flight at start)",
  "acct",
  "__ia32_sys_acct",
  "quotactl",
  "__ia32_sys_quotactl",
  "unshare entry (calls under way)",
  "__ia32_sys_unshare entry",
  "close_range entry (calls under way)",
  "__ia32_sys_close_range entry",
] as const;

/** The filesystems that the kernel side does not track (the same list as filedeck-holders.bpf.c `untracked_magic`), by `statfs` type and name */
const UNTRACKED_FS = new Map<number, string>([
  [0x9fa0, "proc"], [0x62656572, "sysfs"], [0x27e0eb, "cgroup"], [0x63677270, "cgroup2"], [0x1cd1, "devpts"], [0x794c7630, "overlay"],
  [0x09041934, "anon_inodefs"], [0x534f434b, "sockfs"], [0x50495045, "pipefs"], [0x64626720, "debugfs"], [0x74726163, "tracefs"], [0xcafe4a11, "bpf"],
  [0x6e736673, "nsfs"], [0x19800202, "mqueue"], [0x42494e4d, "binfmt_misc"], [0x73636673, "securityfs"], [0x62656570, "configfs"], [0x6165676c, "pstore"],
  [0xde5e81e4, "efivarfs"],
]);

/**
 * The filesystems where a proof is given. The kernel side names a file by the device number of its superblock (`sb->s_dev`) and the inode number. `stat`
 * gives that device number only where the filesystem uses the generic code for it (`generic_fillattr`). btrfs does not (every subvolume has a device number
 * of its own that no superblock has), and neither do some network and FUSE filesystems: there a held file never matches the path. These four do; the kernel
 * code of each one ends in `generic_fillattr` (ext2, ext3 and ext4 share the type number of ext4).
 */
export const PROVEN_FS = new Map<number, string>([
  [0xef53, "ext4"], [0x58465342, "xfs"], [0x01021994, "tmpfs"], [0xf2f52010, "f2fs"],
]);
const FS_NAMES = new Map<number, string>([
  [0x9123683e, "btrfs"], [0x2fc12fc1, "zfs"], [0x6969, "nfs"], [0x65735546, "fuse"], [0x5346544e, "ntfs"], [0x4d44, "vfat"], [0xff534d42, "cifs"],
  [0x73717368, "squashfs"], [0x2011bab0, "exfat"], [0x858458f6, "ramfs"], [0x00c36400, "ceph"], [0x7461636f, "ocfs2"], [0x6a656666, "jffs2"],
]);

/** Why a proof cannot be given on a filesystem (its `statfs` type), or undefined when it can */
export function fsReason(type: number, what: string, untracked: ReadonlyMap<number, string> = UNTRACKED_FS, proven: ReadonlyMap<number, string> | "any" = PROVEN_FS): string | undefined {
  const bad = untracked.get(type);
  if (bad) return `the filesystem of ${what} (${bad}) is not tracked`;
  if (proven === "any" || proven.has(type)) return undefined;
  const name = FS_NAMES.get(type) ?? `type 0x${type.toString(16)}`;
  return `the filesystem of ${what} (${name}) is not one where the device number of a file is known to be the kernel's: a hold on it could not be matched`;
}

const MAX_HOLDERS = 500;
const MAX_INFLIGHT = 16;
const MAX_TRIES = 3;

export class Holders extends EventEmitter {
  readonly table = new HoldersTable();
  state: HoldersState;
  reason: string | undefined;
  /** bits of the hooks that the helper could not load */
  softMissing = 0;
  ringBytes = 0;
  /** counters from the helper */
  drops = 0;
  helperEvents = 0;
  restarts = 0;
  snapshots = 0;
  snapshotFailures = 0;
  rate = 0;
  #proc: HelperProc | undefined;
  #decoder = new HolderDecoder();
  #closed = false;
  #backoff = 0;
  #restartTimer: NodeJS.Timeout | undefined;
  #seeding = false;
  #inflight = new Map<number, { timer: NodeJS.Timeout; done: Array<() => void> }>();
  #syncSeq = 0;
  #syncWaiters = new Map<number, { timer: NodeJS.Timeout; resolve: (ok: boolean) => void }>();
  #rateAt = 0;
  #rateEvents = 0;
  readonly o: HoldersOptions;

  constructor(o: HoldersOptions) {
    super();
    this.o = o;
    const platform = o.platform ?? process.platform;
    if (!o.helper) {
      this.state = "disabled";
      this.reason = "not enabled (FILEDECK_HOLDERS is not set)";
    } else if (platform !== "linux") {
      this.state = "unavailable";
      this.reason = `needs Linux (this is ${platform})`;
    } else {
      this.state = "starting";
    }
  }

  get #log(): (s: string) => void {
    return this.o.log ?? ((s) => console.error(s));
  }

  /** starts the helper (no-op where the feature is off or unavailable) */
  start(): void {
    if (this.state !== "starting" || this.#proc || this.#closed) return;
    this.#spawn();
  }

  #spawn(): void {
    if (this.#closed) return;
    this.table.reset();
    this.#decoder = new HolderDecoder();
    this.#seeding = false;
    this.softMissing = 0;
    this.table.markInflightUnknown(); // (reset above: until the start-up pass has read the unix sockets, the files in flight are not known)
    const args = ["--ring-mb", String(this.o.ringMb ?? 16), "--ignore", String(process.pid)];
    let p: HelperProc;
    try {
      p = (this.o.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["pipe", "pipe", "pipe"] }) as unknown as HelperProc))(this.o.helper, args);
    } catch (e) {
      this.#unavailable(`the helper did not start: ${(e as Error).message}`);
      return;
    }
    this.#proc = p;
    let startedAt = Date.now();
    p.stdout?.on("data", (chunk: Buffer) => {
      if (this.#proc === p) this.#onData(chunk);
    });
    p.stderr?.on("data", (d: Buffer) => this.#log(`holders helper: ${d.toString().trim().slice(0, 300)}`));
    p.stdin?.on?.("error", () => {});
    let ended = false;
    const gone = (why: string) => {
      if (ended) return;
      ended = true;
      if (this.#proc !== p) return;
      this.#proc = undefined;
      this.#failInflight();
      if (this.#closed || this.state === "unavailable") return;
      // an unexpected end: start again from nothing (the table cannot be trusted over a gap)
      this.restarts++;
      this.state = "starting";
      this.reason = `the helper ended (${why}); restarting`;
      this.table.reset();
      const stable = Date.now() - startedAt > 60_000;
      this.#backoff = stable ? 0 : Math.min(this.o.restartMaxMs ?? 300_000, this.#backoff ? this.#backoff * 2 : (this.o.restartMinMs ?? 1000));
      this.#log(`holders helper ended (${why}); restarting in ${this.#backoff} ms`);
      this.#restartTimer = setTimeout(() => this.#spawn(), this.#backoff);
      this.#restartTimer.unref?.();
      this.emit("progress");
    };
    p.on("error", (e: Error) => {
      if (this.#proc === p && this.state !== "unavailable") this.#unavailable(`the helper did not start: ${e.message}`);
      ended = true;
    });
    p.on("exit", (code: number | null, sig: string | null) => {
      if (code === 3 && this.state !== "unavailable") this.#unavailable("the helper refused to start (status 3)");
      else gone(code === null ? `signal ${sig}` : `status ${code}`);
    });
    startedAt = Date.now();
  }

  #unavailable(reason: string): void {
    this.state = "unavailable";
    this.reason = reason;
    this.table.reset();
    this.#failInflight();
    this.#log(`holders: unavailable: ${reason}`);
    this.emit("progress");
  }

  #onData(chunk: Buffer): void {
    const d = this.#decoder.push(chunk);
    if ("failure" in d) {
      this.#unavailable(d.failure);
      this.#proc?.kill();
      return;
    }
    for (const rec of d.recs) this.#record(rec);
    if (d.recs.length) {
      this.#pump();
      this.emit("progress");
    }
  }

  #record(rec: HolderRec): void {
    switch (rec.type) {
      case HT.HELLO:
        this.softMissing = rec.aux;
        this.ringBytes = rec.chain[0] ?? 0;
        this.table.beginSeed();
        this.#seeding = true;
        return;
      case HT.STATS:
        this.helperEvents = rec.chain[0] ?? 0;
        this.drops = rec.chain[1] ?? 0;
        this.#sampleRate();
        return;
      case HT.SEEDEND:
        this.table.apply(rec);
        this.#seeding = false;
        this.state = "ready";
        this.reason = undefined;
        this.#backoffReset();
        return;
      case HT.SYNC:
        // every record before this one is in the table: the questions that sent `sync` up to this number may use it
        for (const [n, w] of this.#syncWaiters) {
          if (n > rec.aux) continue;
          clearTimeout(w.timer);
          this.#syncWaiters.delete(n);
          w.resolve(true);
        }
        return;
      case HT.SNAPEND: {
        this.table.apply(rec);
        const w = this.#inflight.get(rec.pid);
        if (w) {
          clearTimeout(w.timer);
          this.#inflight.delete(rec.pid);
          this.snapshots++;
          for (const f of w.done) f();
        }
        return;
      }
      default:
        this.table.apply(rec);
    }
  }

  #backoffReset(): void {
    this.#backoff = 0;
  }

  #sampleRate(): void {
    const now = Date.now();
    if (this.#rateAt && now > this.#rateAt) this.rate = Math.max(0, ((this.helperEvents - this.#rateEvents) * 1000) / (now - this.#rateAt));
    this.#rateAt = now;
    this.#rateEvents = this.helperEvents;
  }

  /** asks the helper to read the processes whose events may be lost, a few at a time (nothing runs on a timer: this runs after events arrive) */
  #pump(): void {
    if (this.state === "unavailable" || !this.#proc) return;
    const t = this.table;
    if (this.#seeding) return;
    if (t.globalDirty) {
      // events of unknown pids were lost: read everything again, once
      t.beginSeed();
      this.#seeding = true;
      this.#send("seed\n");
      return;
    }
    for (const pid of t.gaps().dirtyPids) {
      if (this.#inflight.size >= MAX_INFLIGHT) break;
      if (this.#inflight.has(pid) || t.windows.has(pid)) continue;
      const st = t.procs.get(pid);
      if (st && st.failures >= MAX_TRIES) continue;
      this.#request(pid);
    }
  }

  #send(s: string): boolean {
    try {
      this.#proc?.stdin?.write(s);
      return true;
    } catch {
      return false;
    }
  }

  /** reads one process again; resolves when the helper has answered (or the answer did not come) */
  #request(pid: number): Promise<void> {
    const have = this.#inflight.get(pid);
    if (have) return new Promise((r) => have.done.push(r));
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#inflight.delete(pid);
        this.snapshotFailures++;
        this.table.noteFailure(pid);
        resolve();
        this.emit("progress");
      }, this.o.readMs ?? 15_000);
      timer.unref?.();
      this.#inflight.set(pid, { timer, done: [resolve] });
      if (!this.#send(`snap ${pid}\n`)) {
        clearTimeout(timer);
        this.#inflight.delete(pid);
        resolve();
      }
    });
  }

  #failInflight(): void {
    for (const [, w] of this.#inflight) {
      clearTimeout(w.timer);
      for (const f of w.done) f();
    }
    this.#inflight.clear();
    for (const [, w] of this.#syncWaiters) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
    this.#syncWaiters.clear();
  }

  /**
   * The read barrier. The helper copies the ring, reads the lost-event map and the skipped program runs, and answers (docs/holders.md). A hold that was made
   * before this call is in the table, or a DIRTY record is, when the answer is here. Resolves false when there is no answer in time (then nothing is proven).
   * The wait is one timer that lives only while the answer is pending.
   */
  #sync(): Promise<boolean> {
    if (!this.#proc || this.state !== "ready") return Promise.resolve(false);
    const n = ++this.#syncSeq;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.#syncWaiters.delete(n);
        resolve(false);
      }, this.o.syncMs ?? 8000);
      this.#syncWaiters.set(n, { timer, resolve });
      if (!this.#send(`sync ${n}\n`)) {
        clearTimeout(timer);
        this.#syncWaiters.delete(n);
        resolve(false);
      }
    });
  }

  #waitProgress(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.off("progress", done);
        resolve();
      };
      const t = setTimeout(done, ms); // (not unref'd: a question that waits must keep the process alive for this short time)
      this.once("progress", done);
    });
  }

  /** Waits (bounded) until the start-up pass is over and no process is waiting to be read again. */
  async #settle(): Promise<void> {
    const until = Date.now() + (this.o.settleMs ?? 8000);
    for (;;) {
      this.table.settleMoves();
      this.#pump();
      const g = this.table.gaps();
      const waiting = !this.table.seeded || this.table.globalDirty || this.#inflight.size > 0 || g.dirtyPids.length > 0;
      if (!waiting || this.state === "unavailable" || this.state === "disabled" || Date.now() >= until) return;
      await this.#waitProgress(Math.min(250, until - Date.now()));
    }
  }

  // ---- the question ----

  async query(real: string, virtual: string): Promise<HoldersAnswer> {
    const base = (): HoldersAnswer => ({
      path: virtual,
      proven: false,
      reasons: [],
      held: false,
      holders: [],
      mounts: [],
      feature: { state: this.state, ...(this.reason ? { reason: this.reason } : {}) },
      table: this.table.size(),
      at: new Date().toISOString(),
    });
    if (this.state === "disabled" || this.state === "unavailable") return { ...base(), reasons: [this.reason ?? "the holder table is not available"] };
    const reasons: string[] = [];
    const st = await fs.stat(real, { bigint: true });
    const roots: Array<{ dev: number; ino: number }> = [];
    if (st.ino >= 1n << 53n) reasons.push("the inode number of the path is too large to compare");
    roots.push({ dev: kernelDev(st.dev), ino: Number(st.ino) });
    const fsOf = async (p: string, what: string) => {
      const type = (await fs.statfs(p).catch(() => undefined))?.type;
      if (type === undefined) return reasons.push(`the filesystem of ${what} could not be read`);
      const why = fsReason(Number(type), what, this.o.untrackedFs ?? UNTRACKED_FS, this.o.provenFs ?? PROVEN_FS);
      if (why) reasons.push(why);
    };
    await fsOf(real, "the path");

    // mounts inside the path hold files of other filesystems that belong to it; overlay layers are held by the kernel
    const mounts: HolderMount[] = [];
    for (const m of await this.#mountsUnder(virtual)) {
      mounts.push(m.mount);
      if (m.mount.reason === "mount inside") {
        const ms = await fs.stat(`${this.o.root === "/" ? "" : this.o.root}${m.mount.mountpoint}`, { bigint: true }).catch(() => undefined);
        if (ms && ms.ino < 1n << 53n) {
          roots.push({ dev: kernelDev(ms.dev), ino: Number(ms.ino) });
          await fsOf(`${this.o.root === "/" ? "" : this.o.root}${m.mount.mountpoint}`, `the mount ${m.mount.mountpoint}`);
        } else reasons.push(`the mount ${m.mount.mountpoint} could not be read`);
      }
    }

    // overlays in other mount namespaces, and what the kernel holds without a process (loop devices, swap files)
    let standing: { dev: number; layers: string[] };
    const foreign = await (this.o.foreignMounts ?? ((v) => this.#foreignMounts(v)))(virtual);
    const kernel = await (this.o.kernelHolds ?? ((v, r) => this.#kernelHolds(v, r)))(virtual, roots);
    for (const r of [foreign, kernel]) {
      mounts.push(...r.mounts);
      if (r.unreadable) reasons.push(`${r.unreadable} places that could hold the path could not be read (mount namespaces of other users, or a kernel list)`);
    }
    standing = { dev: kernelDev(st.dev), layers: foreign.layers ?? [] };

    if (!(await this.#sync())) reasons.push("the helper did not answer the sync request: records may still be on their way");
    await this.#settle();
    let found = this.table.find(roots);
    // mappings are never released by an event: the processes that match by a mapping are read again unless that was done just now
    const fresh = this.o.mapsFreshMs ?? 2000;
    const stale = [...found.values()].filter((m) => m.kinds.has("mmap") && Date.now() - (this.table.procs.get(m.pid)?.readAt ?? 0) > fresh).map((m) => m.pid);
    if (stale.length && this.state === "ready") {
      for (const pid of stale) this.table.markDirty(pid);
      await this.#settle();
      found = this.table.find(roots);
    }

    const gaps = this.table.gaps();
    if (this.state !== "ready" || gaps.unseeded) reasons.push("the table is still being filled by the start-up pass");
    if (gaps.global) reasons.push("events of unknown processes were lost: the table is read again");
    if (gaps.dirtyPids.length) reasons.push(`${gaps.dirtyPids.length} processes are being read again after lost events`);
    if (gaps.unreadable.length) reasons.push(`${gaps.unreadable.length} processes could not be read`);
    if (gaps.shared.length) reasons.push(`${gaps.shared.length} processes share a file table or folders with another process: what one does is not seen as the other's`);
    if (gaps.uring.length) reasons.push(`${gaps.uring.length} processes hold an io_uring with registered files: the ring holds them and no hook sees them`);
    if (gaps.full) reasons.push("the table is full and stopped taking events");
    if (gaps.sticky.includes(1)) reasons.push("a process turned on process accounting (acct) since the helper started: the kernel holds the accounting file");
    if (gaps.sticky.includes(2)) reasons.push("a process turned quotas on (quotactl) since the helper started: the kernel holds the quota files");
    if (gaps.sticky.includes(3)) reasons.push("the kernel has process accounting and its file cannot be read here (the field is not in the kernel's BTF): the kernel may hold an accounting file");
    if (gaps.scmLost) reasons.push("a record about descriptors sent in a message was lost: the files in flight are not known");
    if (gaps.inflightUnknown) reasons.push("files that were in flight in a message are not known until the start-up pass has read the unix sockets");
    reasons.push(...(await (this.o.standingReasons ?? ((c) => this.#standingReasons(c)))(standing)));
    for (let i = 0; i < SOFT_HOOKS.length; i++) if (this.softMissing & (1 << i)) reasons.push(`a hook is missing in this kernel: ${SOFT_HOOKS[i]}`);

    const all = [...found.values()].sort((a, b) => a.pid - b.pid);
    const kindOrder: HoldKind[] = ["cwd", "root", "exe", "fd", "mmap", "inflight"];
    const holders: Holder[] = [];
    for (const m of all.slice(0, MAX_HOLDERS)) {
      const h: Holder = { pid: m.pid, comm: m.comm, kinds: kindOrder.filter((k) => m.kinds.has(k)) };
      if (m.uncertain) h.uncertain = true;
      Object.assign(h, await this.#where(m.pid));
      holders.push(h);
    }
    const ans = base();
    ans.reasons = reasons;
    ans.proven = reasons.length === 0;
    ans.holders = holders;
    if (all.length > MAX_HOLDERS) ans.holdersTruncated = true;
    ans.mounts = mounts;
    ans.held = holders.length > 0 || mounts.length > 0;
    return ans;
  }

  /** the container and pod of a process, from its cgroup */
  async #where(pid: number): Promise<{ container?: string; pod?: string }> {
    try {
      const text = await fs.readFile(`${this.o.root === "/" ? "" : this.o.root}/proc/${pid}/cgroup`, "utf8");
      return parseCgroup(text);
    } catch {
      return {};
    }
  }

  /**
   * Overlay mounts in mount namespaces other than the host's: a mount that a container made for itself uses a folder as a layer, and /proc/1/mountinfo does
   * not show it. One process of each other namespace is read. A process whose namespace cannot be read (another user's, without CAP_SYS_PTRACE) counts as
   * unreadable: its namespace may hold such a mount.
   */
  async #foreignMounts(virtual: string): Promise<{ mounts: HolderMount[]; unreadable: number; layers: string[] }> {
    const proc = `${this.o.root === "/" ? "" : this.o.root}/proc`;
    const out: HolderMount[] = [];
    const layers: string[] = [];
    let unreadable = 0;
    let names: string[];
    try {
      names = (await fs.readdir(proc)).filter((n) => /^[0-9]+$/.test(n));
    } catch {
      return { mounts: out, unreadable: 1, layers };
    }
    const host = await fs.readlink(`${proc}/1/ns/mnt`).catch(() => undefined);
    if (host === undefined) unreadable++;
    const spaces = new Map<string, string>(); // namespace -> one pid in it
    for (let i = 0; i < names.length; i += 64) {
      await Promise.all(
        names.slice(i, i + 64).map(async (n) => {
          try {
            const link = await fs.readlink(`${proc}/${n}/ns/mnt`);
            if (link !== host && !spaces.has(link)) spaces.set(link, n);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ESRCH") unreadable++; // (a process that ended while the list was read is fine)
          }
        }),
      );
    }
    for (const pid of spaces.values()) {
      try {
        const text = await fs.readFile(`${proc}/${pid}/mountinfo`, "utf8");
        out.push(...mountsUnder(text, virtual).filter((m) => m.reason === "overlay layer"));
        layers.push(...overlayLayers(text));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ESRCH") unreadable++;
      }
    }
    return { mounts: out, unreadable, layers };
  }

  /** a file is in the tree when its name is under it, or when it or a folder above it is the tree (by device and inode: a link, a bind mount or another name) */
  async #inTree(file: string, virtual: string, roots: ReadonlyArray<{ dev: number; ino: number }>): Promise<boolean> {
    const base = this.o.root === "/" ? "" : this.o.root;
    if (under(file, virtual)) return true;
    let p = file;
    for (let i = 0; i < 64; i++) {
      const st = await fs.stat(`${base}${p}`, { bigint: true }).catch(() => undefined);
      if (!st) return false;
      const dev = kernelDev(st.dev);
      if (st.ino < 1n << 53n && roots.some((r) => r.dev === dev && r.ino === Number(st.ino))) return true;
      const up = path.posix.dirname(p);
      if (up === p) return false;
      p = up;
    }
    return false;
  }

  /** What the kernel holds without a process: the backing files of loop devices, the swap files, file-backed mounts, zram and binfmt_misc files. */
  async #kernelHolds(virtual: string, roots: ReadonlyArray<{ dev: number; ino: number }>): Promise<{ mounts: HolderMount[]; unreadable: number }> {
    const base = this.o.root === "/" ? "" : this.o.root;
    const inTree = (file: string) => this.#inTree(file, virtual, roots);
    const out: HolderMount[] = [];
    let unreadable = 0;
    try {
      for (const n of (await fs.readdir(`${base}/sys/block`)).filter((x) => x.startsWith("loop"))) {
        try {
          const file = (await fs.readFile(`${base}/sys/block/${n}/loop/backing_file`, "utf8")).replace(/\n$/, "").replace(/ \(deleted\)$/, "");
          if (file && (await inTree(file))) out.push({ mountpoint: file, fstype: n, reason: "loop device" });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENXIO") unreadable++; // (a loop device without a file has no such attribute)
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unreadable++;
    }
    try {
      for (const line of (await fs.readFile(`${base}/proc/swaps`, "utf8")).split("\n").slice(1)) {
        const name = octal(line.split(/\s+/)[0] ?? "");
        if (name && (await inTree(name))) out.push({ mountpoint: name, fstype: "swap", reason: "swap file" });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unreadable++;
    }
    // a mount whose source is a file (a file-backed erofs or squashfs mount, a bind mount of a file): the kernel holds the file
    for (const line of (await this.#hostMountinfo()).split("\n")) {
      const dash = line.indexOf(" - ");
      if (dash < 0) continue;
      const post = line.slice(dash + 3).split(" ");
      const src = octal(post[1] ?? "");
      if (post[0] !== "overlay" && src.startsWith("/") && !src.startsWith("/dev/") && (await inTree(src))) out.push({ mountpoint: octal(line.slice(0, dash).split(" ")[4] ?? ""), fstype: post[0] ?? "", reason: "file-backed mount" });
    }
    // a zram device that has a file's block device as backing device, and the files of binfmt_misc entries with the F flag (the kernel opens the interpreter)
    try {
      for (const n of (await fs.readdir(`${base}/sys/block`)).filter((x) => x.startsWith("zram"))) {
        const b = (await fs.readFile(`${base}/sys/block/${n}/backing_dev`, "utf8").catch(() => "")).trim();
        if (b.startsWith("/") && !b.startsWith("/dev/") && (await inTree(b))) out.push({ mountpoint: b, fstype: n, reason: "zram backing device" });
      }
    } catch {
      // no zram
    }
    try {
      for (const n of await fs.readdir(`${base}/proc/sys/fs/binfmt_misc`)) {
        if (n === "register" || n === "status") continue;
        const text = await fs.readFile(`${base}/proc/sys/fs/binfmt_misc/${n}`, "utf8").catch(() => "");
        const interp = /^interpreter (.+)$/m.exec(text)?.[1];
        if (interp && /^flags:.*F/m.test(text) && (await inTree(interp))) out.push({ mountpoint: interp, fstype: "binfmt_misc", reason: "binfmt_misc interpreter" });
      }
    } catch {
      // no binfmt_misc
    }
    return { mounts: out, unreadable };
  }

  /**
   * Kernel features that hold files with no process behind them, and that no hook sees. Each one that is there is a reason (it cannot be asked which files):
   * the kernel NFS server (its exports, and a folder that open by handle joins to a new parent without a rename), the in-kernel SMB server, the LIO target
   * with file backstores, and a FUSE filesystem (its server can have the kernel hold backing files, "passthrough"). An overlay that was unmounted lazily
  
   */
  async #standingReasons(ctx: { dev: number; layers: string[] }): Promise<string[]> {
    const base = this.o.root === "/" ? "" : this.o.root;
    const out: string[] = [];
    const modules = await fs.readFile(`${base}/proc/modules`, "utf8").catch(() => "");
    const exists = (p: string) => fs.stat(`${base}${p}`).then(() => true, () => false);
    // A server that is there but serves nothing holds nothing. The NFS server counts when the module is there (loaded, built in, or its control directory) and
    // an `nfsd` kernel thread runs (hostPID shows it, in every network namespace), or when its thread count says so or cannot be read. The list of exports is
    // never used: /proc/fs/nfs/exports answers for the network namespace of the reader and is a cache that fills on demand, so an empty list proves nothing.
    // The SMB server counts while its control device is there, which is as long as the module is loaded (it says nothing about open files). The LIO target
    // counts with a fileio backstore, or, when configfs cannot be read, when its module `target_core_file` is loaded.
    let nfsd = false;
    if (/^nfsd /m.test(modules) || (await exists("/sys/module/nfsd")) || (await exists("/proc/fs/nfsd"))) {
      const text = await fs.readFile(`${base}/proc/fs/nfsd/threads`, "utf8").then((t) => t, (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : null));
      if (text === null) nfsd = true; // (it is there and cannot be read)
      else if (text !== undefined) nfsd = !(Number(text.trim()) === 0);
      if (!nfsd) nfsd = await this.#hasThread("nfsd");
    }
    const ksmbd = await exists("/sys/class/ksmbd-control");
    const configfs = await fs.readdir(`${base}/sys/kernel/config/target/core`).then((n) => n, () => undefined);
    const lio = configfs !== undefined ? configfs.some((n) => n.startsWith("fileio_")) : /^target_core_file /m.test(modules);
    if (nfsd) out.push("the kernel NFS server (nfsd) is serving: its exports hold files that no process holds, and open by handle can move a folder without a rename");
    if (ksmbd) out.push("the in-kernel SMB server (ksmbd) is loaded: the files that it has open are no process descriptors");
    if (lio) out.push("the LIO target has a file backstore (fileio), or its configuration cannot be read with the module loaded: its file backstores hold files in the kernel");
    if (process.arch === "arm64") {
      const el0 = (await fs.readFile(`${base}/sys/devices/system/cpu/aarch32_el0`, "utf8").catch(() => "")).trim();
      if (el0) out.push("this kernel runs 32-bit processes (arm64 aarch32_el0): their dup2 call is not hooked");
    }
    // a FUSE connection in any mount namespace (the host mount table shows only its own)
    if ((await fs.readdir(`${base}/sys/fs/fuse/connections`).catch(() => [])).length > 0) out.push("a FUSE connection exists (in some mount namespace): its server can have the kernel hold backing files (passthrough), and no hook sees them");
    // an md array with a bitmap file: the kernel holds the file
    try {
      for (const n of (await fs.readdir(`${base}/sys/block`)).filter((x) => x.startsWith("md"))) {
        if ((await fs.readFile(`${base}/sys/block/${n}/md/bitmap/location`, "utf8").catch(() => "")).trim() === "file") {
          out.push(`the md array ${n} keeps its bitmap in a file: the kernel holds it`);
          break;
        }
      }
    } catch {
      // no md
    }
    const info = await this.#hostMountinfo();
    // quota: the quota files of a filesystem with quotas on are held by the kernel (and the mount options say that they are on)
    const devOf = (s: string) => {
      const m = /^(\d+):(\d+)$/.exec(s);
      return m ? ((Number(m[1]) << 20) | Number(m[2])) >>> 0 : -1;
    };
    for (const line of info.split("\n")) {
      const dash = line.indexOf(" - ");
      if (dash < 0) continue;
      const pre = line.slice(0, dash).split(" ");
      if (devOf(pre[2] ?? "") === ctx.dev && /(?:^|,)(?:usrquota|grpquota|prjquota|usrjquota|grpjquota|jqfmt|quota)(?:[=,]|$)/.test(`${pre[5] ?? ""},${line.slice(dash + 3).split(" ").slice(2).join(" ")}`)) {
        out.push("the filesystem of the path has quotas on: the kernel holds its quota files");
        break;
      }
    }
    // An overlay that was unmounted lazily (umount -l) is in no mount table and holds its layers. It can only be told by where overlays are: when the path
    // is on a filesystem that an overlay mount uses for a layer, such a mount may have been there.
    const layers = [...new Set([...ctx.layers, ...overlayLayers(info)])];
    if (layers.length > 400) out.push("more than 400 overlay layers: they were not all checked, and an overlay that was unmounted lazily may hold one on the filesystem of the path");
    if (await this.#layersOnDevice(layers, ctx.dev))
      out.push("the filesystem of the path holds overlay layers: an overlay that was unmounted lazily holds its layers and is in no mount table");
    for (const line of info.split("\n")) {
      const dash = line.indexOf(" - ");
      if (dash >= 0 && /^fuse(\.|$)/.test(line.slice(dash + 3).split(" ")[0] ?? "")) {
        out.push("a FUSE filesystem is mounted: its server can have the kernel hold backing files (passthrough), and no hook sees them");
        break;
      }
    }
    return out;
  }

  /** is a kernel thread (or any process) of this name running? Read from /proc/<pid>/comm: with hostPID it shows the host's threads. */
  async #hasThread(name: string): Promise<boolean> {
    const proc = `${this.o.root === "/" ? "" : this.o.root}/proc`;
    const list = await fs.readdir(proc).catch(() => undefined);
    if (list === undefined) return true; // (the list of processes cannot be read: the server may run)
    const pids = list.filter((n) => /^[0-9]+$/.test(n));
    for (let i = 0; i < pids.length; i += 64) {
      const hits = await Promise.all(pids.slice(i, i + 64).map(async (p) => (await fs.readFile(`${proc}/${p}/comm`, "utf8").catch(() => "")).trim() === name));
      if (hits.some(Boolean)) return true;
    }
    return false;
  }

  async #hostMountinfo(): Promise<string> {
    return fs.readFile(`${this.o.root === "/" ? "" : this.o.root}/proc/1/mountinfo`, "utf8").catch(() => "");
  }

  /** is any of these folders on the device? (at most 400 are asked, once each) */
  async #layersOnDevice(layers: string[], dev: number): Promise<boolean> {
    const base = this.o.root === "/" ? "" : this.o.root;
    const uniq = [...new Set(layers)].slice(0, 400);
    for (let i = 0; i < uniq.length; i += 32) {
      const hits = await Promise.all(uniq.slice(i, i + 32).map(async (l) => {
        const s = await fs.stat(`${base}${l}`, { bigint: true }).catch(() => undefined);
        return s !== undefined && kernelDev(s.dev) === dev;
      }));
      if (hits.some(Boolean)) return true;
    }
    return false;
  }

  async #mountsUnder(virtual: string): Promise<Array<{ mount: HolderMount }>> {
    let text: string;
    try {
      text = await fs.readFile(`${this.o.root === "/" ? "" : this.o.root}/proc/1/mountinfo`, "utf8");
    } catch {
      return [];
    }
    return mountsUnder(text, virtual).map((mount) => ({ mount }));
  }

  // ---- metrics ----

  metrics(): string[] {
    const sz = this.table.size();
    const g = this.table.gaps();
    return [
      "# HELP filedeck_holders_available 1 when the holder table is live (the eBPF helper runs and the start-up pass is done)",
      "# TYPE filedeck_holders_available gauge",
      `filedeck_holders_available ${this.state === "ready" ? 1 : 0}`,
      "# HELP filedeck_holders_state The state of the holder table: disabled, starting, ready or unavailable",
      "# TYPE filedeck_holders_state gauge",
      ...(["disabled", "starting", "ready", "unavailable"] as const).map((s) => `filedeck_holders_state{state="${s}"} ${this.state === s ? 1 : 0}`),
      "# HELP filedeck_holders_table_pids Processes in the holder table",
      "# TYPE filedeck_holders_table_pids gauge",
      `filedeck_holders_table_pids ${sz.pids}`,
      "# HELP filedeck_holders_table_files Distinct held files in the holder table",
      "# TYPE filedeck_holders_table_files gauge",
      `filedeck_holders_table_files ${sz.files}`,
      "# HELP filedeck_holders_table_holds Holds (process and file pairs) in the holder table",
      "# TYPE filedeck_holders_table_holds gauge",
      `filedeck_holders_table_holds ${sz.holds}`,
      "# HELP filedeck_holders_events_total Events that the kernel side sent",
      "# TYPE filedeck_holders_events_total counter",
      `filedeck_holders_events_total ${this.helperEvents}`,
      "# HELP filedeck_holders_events_per_second Events per second between the last two reports of the helper",
      "# TYPE filedeck_holders_events_per_second gauge",
      `filedeck_holders_events_per_second ${this.rate.toFixed(1)}`,
      "# HELP filedeck_holders_ring_drops_total Events that did not fit in the ring buffer (the processes are read again)",
      "# TYPE filedeck_holders_ring_drops_total counter",
      `filedeck_holders_ring_drops_total ${this.drops}`,
      "# HELP filedeck_holders_unproven_pids Processes that are waiting to be read again or could not be read",
      "# TYPE filedeck_holders_unproven_pids gauge",
      `filedeck_holders_unproven_pids ${g.dirtyPids.length + g.unreadable.length}`,
      "# HELP filedeck_holders_unreadable_pids Processes that could not be read after several tries",
      "# TYPE filedeck_holders_unreadable_pids gauge",
      `filedeck_holders_unreadable_pids ${g.unreadable.length}`,
      "# HELP filedeck_holders_snapshots_total Processes that were read again",
      "# TYPE filedeck_holders_snapshots_total counter",
      `filedeck_holders_snapshots_total ${this.snapshots}`,
      "# HELP filedeck_holders_snapshot_failures_total Reads of one process that got no answer in time",
      "# TYPE filedeck_holders_snapshot_failures_total counter",
      `filedeck_holders_snapshot_failures_total ${this.snapshotFailures}`,
      "# HELP filedeck_holders_helper_restarts_total Unexpected ends of the helper",
      "# TYPE filedeck_holders_helper_restarts_total counter",
      `filedeck_holders_helper_restarts_total ${this.restarts}`,
    ];
  }

  status(): { state: HoldersState; reason?: string; pids: number; files: number; holds: number } {
    return { state: this.state, ...(this.reason ? { reason: this.reason } : {}), ...this.table.size() };
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#restartTimer);
    this.#failInflight();
    const p = this.#proc;
    this.#proc = undefined;
    try {
      p?.stdin?.write("quit\n");
    } catch {
      // the helper ends when its input closes
    }
    p?.kill();
  }
}

/** The container id (12 characters) and the pod uid of a cgroup file (cgroup v1 and v2, containerd, CRI-O, Docker). */
export function parseCgroup(text: string): { container?: string; pod?: string } {
  const out: { container?: string; pod?: string } = {};
  const c = /(?:cri-containerd-|crio-|docker-|containerd-|libpod-)([0-9a-f]{64})(?:\.scope)?/.exec(text) ?? /\/(?:docker|kubepods[^\n]*)\/([0-9a-f]{64})\b/.exec(text);
  if (c) out.container = c[1]!.slice(0, 12);
  const p = /pod([0-9a-f]{8}[_-][0-9a-f]{4}[_-][0-9a-f]{4}[_-][0-9a-f]{4}[_-][0-9a-f]{12})/.exec(text);
  if (p) out.pod = p[1]!.replaceAll("_", "-");
  return out;
}

const octal = (s: string) => s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));
const under = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);

/**
 * The mounts of the machine (the text of /proc/1/mountinfo) that belong to a folder: a mount whose mount point is inside it, and an overlay that uses
 * a folder inside it (or it) as a layer, which the kernel holds.
 */
export function overlayLayers(mountinfo: string): string[] {
  const out: string[] = [];
  for (const line of mountinfo.split("\n")) {
    const dash = line.indexOf(" - ");
    if (dash < 0) continue;
    const post = line.slice(dash + 3).split(" ");
    if (post[0] !== "overlay") continue;
    const layers = /(?:^|,)(?:lowerdir\+?|upperdir|workdir|datadir\+?)=([^,]*)/g;
    for (let m = layers.exec(post.slice(2).join(" ")); m; m = layers.exec(post.slice(2).join(" "))) for (const d of octal(m[1]!).split(":")) if (d) out.push(d);
  }
  return out;
}

export function mountsUnder(mountinfo: string, dir: string): HolderMount[] {
  const out: HolderMount[] = [];
  for (const line of mountinfo.split("\n")) {
    const dash = line.indexOf(" - ");
    if (dash < 0) continue;
    const pre = line.slice(0, dash).split(" ");
    const post = line.slice(dash + 3).split(" ");
    const mountpoint = octal(pre[4] ?? "");
    const fstype = post[0] ?? "";
    const superOpts = post.slice(2).join(" ");
    if (mountpoint && mountpoint !== dir && under(mountpoint, dir) && fstype !== "overlay") out.push({ mountpoint, fstype, reason: "mount inside" });
    if (fstype === "overlay") {
      const layers = /(?:^|,)(?:lowerdir\+?|upperdir|workdir|datadir\+?)=([^,]*)/g;
      let hit = false;
      for (let m = layers.exec(superOpts); m; m = layers.exec(superOpts)) {
        for (const d of octal(m[1]!).split(":")) if (d && under(d, dir)) hit = true;
      }
      if (hit) out.push({ mountpoint, fstype, reason: "overlay layer" });
    }
  }
  return out;
}
