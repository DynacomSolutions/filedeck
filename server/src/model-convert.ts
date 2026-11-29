import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context, Hono } from "hono";
import { UnsafeFolders, inHeld, openFolder } from "./account-dirs.ts";
import type { Config, ModelConvertConfig } from "./config.ts";
import { FsError } from "./fsops.ts";
import { openChecked, resolveRead } from "./paths.ts";
import { UNPRIVILEGED, sandboxInfo, spawnSandboxed } from "./sandbox.ts";

/**
 * 3D models the browser cannot read by itself (USD, Blender and Unreal files) are converted to GLB on the server, and the
 * viewer then loads the GLB. Every other model format is loaded as it is by the viewer through the ordinary file read route.
 *
 * Server conversion is OFF unless FILEDECK_MODEL_CONVERT is set, because no converter is installed in the image. When it is on, a
 * conversion is bounded: the input size, the output size, the size of the whole work folder, the run time, the memory (RLIMIT_AS)
 * and the largest file (RLIMIT_FSIZE) are limited, the waiting line is short (429 beyond it), one conversion runs at a time on the
 * whole machine (lock files, for the agent and its workers together), and the converter runs at the lowest priority in its own process
 * group (killed together), with no environment, in a private work folder, confined by the sandbox launcher (Landlock) and as user
 * 65534 when the agent is root. Without Landlock nothing runs (501 "conversion needs the sandbox"). The GLB is cached on disk under
 * a bounded folder. Nothing is installed by this code: a converter that is not on the host gives a clear 501.
 */

export type ConvertKind = "usd" | "blend" | "uasset";

/** The extensions that need a server conversion, and the converter family each belongs to. */
const CONVERT_EXT: Readonly<Record<string, ConvertKind>> = { usd: "usd", usda: "usd", usdc: "usd", blend: "blend", uasset: "uasset" };

/** The extension (lower case, no dot) of a name; "" when it has none. A name that is only an extension (".usd") has none. */
const extOf = (name: string): string => {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i < 1 ? "" : base.slice(i + 1).toLowerCase();
};

/** Which converter family handles this file name, or null when the viewer reads the format itself (or it is not a model). */
export function convertKind(name: string): ConvertKind | null {
  const ext = extOf(name);
  return Object.hasOwn(CONVERT_EXT, ext) ? CONVERT_EXT[ext]! : null;
}

export const convertExt = extOf;

/** Largest number of requests that wait for a free conversion slot; more get 429. */
export const MODEL_QUEUE = 8;

/** The program and arguments that turn one input file into one GLB. */
export interface ConverterSpec {
  cmd: string;
  args: (input: string, output: string, ext: string) => string[];
  /** files the converter needs in its work folder, by name */
  files?: Record<string, string>;
}

/**
 * Python that Blender runs: open the .blend (no scripts, no interface) or import the USD file, then export a GLB. The path of the script is in the
 * work folder.
 */
export const BLENDER_SCRIPT = `import sys
import bpy
src, dst, ext = sys.argv[sys.argv.index("--") + 1:][:3]
if ext == "blend":
    bpy.ops.wm.open_mainfile(filepath=src, use_scripts=False, load_ui=False)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.usd_import(filepath=src)
bpy.ops.export_scene.gltf(filepath=dst, export_format="GLB", use_selection=False)
`;

export type Version = [number, number];

/** The version from `blender --version` output ("Blender 4.2.1 LTS"), or null. */
export function parseBlenderVersion(out: string): Version | null {
  const m = /Blender\s+(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Blender 4.2 and later has --offline-mode (no network access from the program or its add-ons). */
export const hasOfflineMode = (v: Version | null): boolean => !!v && (v[0] > 4 || (v[0] === 4 && v[1] >= 2));

/** The command to run for a family, or null when this host has none. `found` resolves a program name to an absolute path (or null). */
export function converterFor(kind: ConvertKind, o: Pick<ModelConvertConfig, "blender" | "uasset">, found: (cmd: string) => string | null, blenderVersion: Version | null = null): ConverterSpec | null {
  if (kind === "uasset") {
    const cmd = o.uasset ? found(o.uasset) : null;
    return cmd ? { cmd, args: (i, out) => [i, out] } : null;
  }
  const cmd = found(o.blender);
  if (!cmd) return null;
  return {
    cmd,
    files: { "convert.py": BLENDER_SCRIPT },
    // --disable-autoexec: a .blend can carry scripts, and none of them may run
    args: (i, out, ext) => [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--noaudio",
      ...(hasOfflineMode(blenderVersion) ? ["--offline-mode"] : []),
      "--python-exit-code",
      "1",
      "--python",
      path.join(path.dirname(i), "convert.py"),
      "--",
      i,
      out,
      ext,
    ],
  };
}

/** Resolve a program name to an executable file: a path as given, or a search of PATH. */
export async function findProgram(cmd: string, pathVar = process.env.PATH ?? ""): Promise<string | null> {
  const ok = (p: string) => fs.access(p, constants.X_OK).then(() => fs.stat(p)).then((s) => s.isFile(), () => false);
  if (cmd.includes("/")) return (await ok(cmd)) ? cmd : null;
  for (const d of pathVar.split(":")) {
    if (!d || !path.isAbsolute(d)) continue;
    const p = path.join(d, cmd);
    if (await ok(p)) return p;
  }
  return null;
}

export type Converted = { file: string } | { data: Buffer };

/** What the converter reads: the identity of the version of the file (path, modification time, size), its size, and a way to read it. */
export interface ModelInput {
  /** names this exact file version; a new version gives a new id (it keys the cache) */
  id: string;
  /** file name (decides the family and the extension) */
  name: string;
  size: number;
  /** a fresh stream of the file from byte 0. A node reads it with its checked handle, a source with its backend, an object store with its reader. */
  open: () => Promise<Readable>;
  /** false: the identity cannot tell versions apart (a source with no modification time), so nothing is cached (default true) */
  cacheable?: boolean;
}

export interface ModelOpts extends ModelConvertConfig {
  /** cache folder; unusable = no cache */
  dir: string;
  queue?: number;
  /** replaces the PATH search (tests) */
  find?: (cmd: string) => Promise<string | null>;
  /** changes how the converter is started (tests); gets what `spawnSandboxed` gets */
  spawn?: typeof spawnSandboxed;
  /** replaces the look at the sandbox (tests) */
  sandbox?: () => Promise<{ state: string }>;
  /** replaces `blender --version` (tests) */
  version?: (cmd: string) => Promise<Version | null>;
  /** how long a cache folder that failed is left alone before it is tried again */
  retryMs?: number;
}

const myUid = () => process.getuid?.() ?? 0;
const isRoot = () => myUid() === 0;

/** `UnsafeFolders` unless the folder is this process's and neither its group nor others may write in it. */
async function ownPrivate(fh: { stat(): Promise<{ uid: number; mode: number }> }, shown: string): Promise<void> {
  const st = await fh.stat();
  if (st.uid !== myUid() || (st.mode & 0o022) !== 0) throw new UnsafeFolders(`${shown} has owner ${st.uid} and mode ${(st.mode & 0o7777).toString(8)}`);
}

/** Bytes of the files under a folder (two levels, at most 2000 entries): what a converter has written. */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  let seen = 0;
  const walk = async (d: string, depth: number): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (++seen > 2000) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < 2) await walk(p, depth + 1);
      } else total += (await fs.lstat(p).catch(() => null))?.size ?? 0;
    }
  };
  await walk(dir, 0);
  return total;
}

/**
 * One conversion slot for the whole machine: lock files `slot-0` ... in a folder that the agent and its workers share. A lock names the process
 * that made it; one whose process is gone, or that is older than `staleMs`, is removed (when this process may). A folder that is not safe
 * (not ours or root's, or writable by others without the sticky bit) is refused.
 */
export class HostLock {
  constructor(
    private dir: string,
    private slots: number,
    private staleMs: number,
  ) {}

  private async open(): Promise<import("node:fs/promises").FileHandle> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o755 }).then(async (made) => {
        // made by this process (as root: every account's worker must be able to make its lock here, the sticky bit keeps them apart)
        if (made && isRoot()) {
          const f = await openFolder(this.dir);
          try {
            await f.chmod(0o1777);
          } finally {
            await f.close();
          }
        }
      });
      const fh = await openFolder(this.dir);
      try {
        const st = await fh.stat();
        const sticky = (st.mode & 0o1000) !== 0;
        if ((st.uid !== 0 && st.uid !== myUid()) || ((st.mode & 0o022) !== 0 && !sticky)) throw new UnsafeFolders(`${this.dir} is not safe`);
        return fh;
      } catch (e) {
        await fh.close();
        throw e;
      }
    } catch (e) {
      throw new FsError(503, "conversion lock folder is not usable: " + (e instanceof UnsafeFolders ? "not safe" : ((e as NodeJS.ErrnoException).code ?? "error")));
    }
  }

  private async stale(at: string): Promise<boolean> {
    const st = await fs.stat(at).catch(() => null);
    if (!st) return true;
    if (Date.now() - st.mtimeMs > this.staleMs) return true;
    const pid = Number((await fs.readFile(at, "utf8").catch(() => "")).trim());
    if (!Number.isInteger(pid) || pid <= 0) return false; // being written
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /** Takes a free slot or throws 429; the returned function gives it back (it removes exactly the lock file made here). */
  async acquire(): Promise<() => Promise<void>> {
    const fh = await this.open();
    try {
      for (let n = 0; n < this.slots; n++) {
        const at = path.join(this.dir, `slot-${n}`);
        const held = inHeld(fh, `slot-${n}`);
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const f = await fs.open(held, "wx", 0o644);
            await f.writeFile(`${process.pid}\n`).catch(() => undefined);
            await f.close();
            return () => fs.unlink(at).catch(() => undefined);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new FsError(503, "conversion lock unavailable");
          }
          if (!(await this.stale(held))) break;
          await fs.unlink(held).catch(() => undefined);
        }
      }
      throw new FsError(429, "another conversion is running on this machine");
    } finally {
      await fh.close();
    }
  }
}

export class ModelConverter {
  private active = 0;
  private waiting: { go: () => void; fail: (e: Error) => void }[] = [];
  private inflight = new Map<string, Promise<Converted>>();
  private failed = new Map<string, { at: number; err: FsError }>();
  private found = new Map<string, Promise<string | null>>();
  private versions = new Map<string, Promise<Version | null>>();
  private used: number | null = null;
  private evicting = false;
  /** the cache folder is left alone until this time after a failure, then tried again */
  private retryAt = 0;
  private host: HostLock | null;
  constructor(private o: ModelOpts) {
    this.host = o.lockDir && o.hostSlots > 0 ? new HostLock(o.lockDir, o.hostSlots, o.timeoutMs * 2 + 30_000) : null;
  }

  /** Whether server conversion is turned on at all. */
  get enabled(): boolean {
    return this.o.enabled;
  }

  /** The converter that would handle this file name now, or null (conversion off, not a convertible type, or no converter on this host). */
  async converter(name: string): Promise<ConverterSpec | null> {
    if (!this.o.enabled) return null;
    const kind = convertKind(name);
    if (!kind) return null;
    const want = kind === "uasset" ? this.o.uasset : this.o.blender;
    if (!want) return null;
    let p = this.found.get(want);
    if (!p) {
      p = (this.o.find ?? findProgram)(want);
      this.found.set(want, p);
      // a missing program is looked for again after a minute (it may be installed while the agent runs)
      void p.then((r) => r === null && setTimeout(() => this.found.delete(want), 60_000).unref());
    }
    const abs = await p;
    const version = kind !== "uasset" && abs ? await this.blenderVersion(abs) : null;
    return converterFor(kind, { blender: this.o.blender, uasset: this.o.uasset }, (c) => (c === want ? abs : null), version);
  }

  private blenderVersion(cmd: string): Promise<Version | null> {
    let v = this.versions.get(cmd);
    if (!v) {
      v =
        this.o.version?.(cmd) ??
        new Promise<Version | null>((resolve) => {
          execFile(cmd, ["--version"], { timeout: 10_000, env: { PATH: "/usr/bin:/bin:/usr/local/bin" }, cwd: "/", ...(isRoot() ? UNPRIVILEGED : {}) }, (err, out) => resolve(err ? null : parseBlenderVersion(String(out))));
        });
      this.versions.set(cmd, v);
    }
    return v;
  }

  private key(i: ModelInput, conv: ConverterSpec) {
    return createHash("sha256").update(`v2\0${i.id}\0${conv.cmd}\0${convertExt(i.name)}`).digest("hex");
  }

  private async slot(signal?: AbortSignal): Promise<() => void> {
    if (this.active >= this.o.concurrency) {
      if (this.waiting.length >= (this.o.queue ?? MODEL_QUEUE)) throw new FsError(429, "model conversion queue full");
      await new Promise<void>((go, fail) => {
        const w = { go, fail };
        this.waiting.push(w);
        signal?.addEventListener(
          "abort",
          () => {
            const n = this.waiting.indexOf(w);
            if (n >= 0) {
              this.waiting.splice(n, 1);
              fail(new FsError(400, "canceled"));
            }
          },
          { once: true },
        );
      });
    } else this.active++;
    return () => {
      const n = this.waiting.shift();
      if (n) n.go();
      else this.active--;
    };
  }

  /** The cache folder, opened without following a link and checked (ours, not writable by others); null while it is unusable. The caller closes it. */
  private async openCache(): Promise<import("node:fs/promises").FileHandle | null> {
    if (Date.now() < this.retryAt) return null;
    try {
      const parentPath = path.dirname(this.o.dir);
      await fs.mkdir(parentPath, { recursive: true, mode: 0o711 });
      const parent = await openFolder(parentPath);
      try {
        await ownPrivate(parent, parentPath);
        await fs.mkdir(inHeld(parent, path.basename(this.o.dir)), { mode: 0o711 }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
        });
        const fh = await openFolder(inHeld(parent, path.basename(this.o.dir)), this.o.dir);
        try {
          await ownPrivate(fh, this.o.dir);
          // passable (0711) but not listable: the converter runs as another user and must reach its work folder; the shard folders and files below stay private
          if (isRoot()) await fh.chmod(0o711);
          return fh;
        } catch (e) {
          await fh.close();
          throw e;
        }
      } finally {
        await parent.close();
      }
    } catch {
      this.retryAt = Date.now() + (this.o.retryMs ?? 60_000);
      return null;
    }
  }

  /** The GLB of the file: from the cache, or by a bounded conversion. Rejects with FsError (501 no converter or no sandbox, 413 too large, 415 not convertible, 429 busy, 504 too slow). */
  async get(i: ModelInput, signal?: AbortSignal): Promise<Converted> {
    const kind = convertKind(i.name);
    const ext = convertExt(i.name);
    if (!kind) throw new FsError(415, `conversion not available for .${ext || "this type"}`);
    const conv = await this.converter(i.name);
    if (!conv) throw new FsError(501, `conversion not available for .${ext}`);
    if (i.size > this.o.maxInputBytes) throw new FsError(413, `file too large to convert (limit ${Math.floor(this.o.maxInputBytes / 1048576)} MiB)`);
    const cacheable = i.cacheable !== false;
    const k = this.key(i, conv);
    if (cacheable) {
      const hit = await this.lookup(k);
      if (hit) return hit;
    }
    const bad = this.failed.get(k);
    if (bad && Date.now() - bad.at < 5 * 60_000) throw bad.err;
    const running = this.inflight.get(k);
    if (running && cacheable) return running;
    const p = (async () => {
      // never run a converter that is not confined
      const sb = await (this.o.sandbox ?? sandboxInfo)();
      if (sb.state !== "landlock") throw new FsError(501, "conversion needs the sandbox");
      const release = await this.slot(signal);
      let freeHost: (() => Promise<void>) | undefined;
      try {
        freeHost = await this.host?.acquire();
        const out = await this.run(i, conv, ext);
        return cacheable ? await this.store(k, out) : { data: out };
      } catch (e) {
        // a conversion that failed for the file (not for the line being full) is not tried again at once
        if (e instanceof FsError && (e.status === 415 || e.status === 413 || e.status === 504)) {
          this.failed.set(k, { at: Date.now(), err: e });
          if (this.failed.size > 2000) this.failed.delete(this.failed.keys().next().value as string);
        }
        throw e;
      } finally {
        await freeHost?.();
        release();
      }
    })();
    if (cacheable) this.inflight.set(k, p);
    try {
      return await p;
    } finally {
      if (cacheable) this.inflight.delete(k);
    }
  }

  /** A cached GLB for the key, or null. */
  private async lookup(k: string): Promise<Converted | null> {
    const fh = await this.openCache();
    if (!fh) return null;
    try {
      const rel = `${k.slice(0, 2)}/${k}.glb`;
      const hit = await fs.stat(inHeld(fh, rel)).catch(() => null);
      if (!hit?.isFile()) return null;
      const now = new Date();
      fs.utimes(inHeld(fh, rel), now, hit.mtime).catch(() => undefined);
      return { file: path.join(this.o.dir, rel) };
    } finally {
      await fh.close();
    }
  }

  /** One conversion in a private work folder, which is removed at the end. */
  private async run(i: ModelInput, conv: ConverterSpec, ext: string): Promise<Buffer> {
    const root = isRoot();
    let base = await this.openCache();
    let basePath = this.o.dir;
    let own: string | null = null;
    if (!base) {
      // no usable cache folder: a private folder of this conversion's own, made here (never the shared temporary folder itself, and never changed)
      own = await fs.mkdtemp(path.join(os.tmpdir(), "filedeck-models-"));
      base = await openFolder(own);
      if (root) await base.chmod(0o711);
      basePath = own;
    }
    let work: import("node:fs/promises").FileHandle | null = null;
    let workPath = "";
    try {
      const made = await fs.mkdtemp(inHeld(base, "work-"));
      const name = path.basename(made);
      workPath = path.join(basePath, name);
      work = await openFolder(inHeld(base, name), workPath);
      await ownPrivate(work, workPath);
      await work.chmod(0o700);
      if (root) await work.chown(UNPRIVILEGED.uid, UNPRIVILEGED.gid);
      const input = path.join(workPath, "input." + ext);
      const output = path.join(workPath, "output.glb");
      const give = async (n: string, data: string | null) => {
        const f = await fs.open(inHeld(work!, n), "wx", 0o600);
        try {
          if (data !== null) await f.writeFile(data);
          if (root) await f.chown(UNPRIVILEGED.uid, UNPRIVILEGED.gid);
          return data === null ? f.createWriteStream() : null;
        } finally {
          if (data !== null) await f.close();
        }
      };
      for (const [n, text] of Object.entries(conv.files ?? {})) await give(n, text);
      // the input is copied, not shared: the converter gets only this folder, and a file that grows while it is read cannot pass the limit
      const sink = await give("input." + ext, null);
      const src = await i.open();
      let seen = 0;
      src.on("data", (c: Buffer) => {
        seen += c.length;
        if (seen > this.o.maxInputBytes) src.destroy(new FsError(413, `file too large to convert (limit ${Math.floor(this.o.maxInputBytes / 1048576)} MiB)`));
      });
      try {
        await pipeline(src, sink!);
      } catch (e) {
        if (e instanceof FsError) throw e;
        throw new FsError(502, "could not read the file");
      }
      await this.exec(conv, workPath, input, output, ext, root);
      const st = await fs.stat(inHeld(work, "output.glb")).catch(() => null);
      if (!st?.isFile() || st.size < 20) throw new FsError(415, `could not convert this .${ext} file`);
      if (st.size >= this.o.maxOutputBytes) throw new FsError(413, `converted model too large (limit ${Math.floor(this.o.maxOutputBytes / 1048576)} MiB)`);
      const out = await fs.readFile(inHeld(work, "output.glb"));
      if (out.subarray(0, 4).toString("latin1") !== "glTF") throw new FsError(415, `could not convert this .${ext} file`);
      return out;
    } finally {
      await work?.close().catch(() => undefined);
      if (own) await fs.rm(own, { recursive: true, force: true });
      else if (workPath) await fs.rm(workPath, { recursive: true, force: true });
      await base.close().catch(() => undefined);
    }
  }

  private async exec(conv: ConverterSpec, work: string, input: string, output: string, ext: string, root: boolean): Promise<void> {
    const start = this.o.spawn ?? spawnSandboxed;
    // limits that hold even if the program ignores ours: address space, the largest file it may write, CPU time and no core file. The shell sets them and becomes the program.
    const kb = Math.ceil(this.o.maxMemoryBytes / 1024);
    const blocks = Math.ceil(this.o.maxOutputBytes / 512);
    const cpu = Math.ceil(this.o.timeoutMs / 1000) + 5;
    const guard = 'ulimit -S -v "$1" && ulimit -S -f "$2" && ulimit -S -t "$3" && ulimit -S -c 0 && shift 3 && exec "$@"';
    let child;
    try {
      child = await start("/bin/sh", ["-c", guard, "model-convert", String(kb), String(blocks), String(cpu), conv.cmd, ...conv.args(input, output, ext)], {
        readWrite: [work],
        // the program's own folder (and where a link to it leads), for a converter that does not live in a system folder
        readExec: [...new Set([path.dirname(conv.cmd), path.dirname(await fs.realpath(conv.cmd).catch(() => conv.cmd))])],
        cwd: work,
        env: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: work, TMPDIR: work, LANG: "C" },
        stdio: ["ignore", "ignore", "ignore"],
        // its own process group, so the time limit stops the program and everything it started
        detached: true,
        ...(root ? UNPRIVILEGED : {}),
      });
    } catch (e) {
      if (e instanceof FsError) throw e;
      throw new FsError(502, "model converter unavailable");
    }
    const group = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* the group is gone */
      }
    };
    // the lowest CPU priority, so a conversion never slows the file service
    try {
      if (child.pid) os.setPriority(child.pid, 19);
    } catch {
      /* the process already ended */
    }
    await new Promise<void>((resolve, reject) => {
      let over: "output" | "disk" | null = null;
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        group();
      }, this.o.timeoutMs);
      // the work folder is watched while the converter writes in it: past the limits the converter is stopped
      let checking = false;
      const watch = setInterval(() => {
        if (checking) return;
        checking = true;
        void Promise.all([fs.stat(output).then((s) => s.size, () => 0), folderBytes(work)])
          .then(([o, all]) => {
            if (o >= this.o.maxOutputBytes) over = "output"; // the file size limit stops the program exactly at the limit
            else if (all > this.o.maxWorkBytes) over = "disk";
            if (over) group();
          })
          .finally(() => (checking = false));
      }, 250);
      const end = () => {
        clearTimeout(timer);
        clearInterval(watch);
      };
      child.on("error", (e) => {
        end();
        reject(new FsError(502, "model converter unavailable: " + ((e as NodeJS.ErrnoException).code ?? "error")));
      });
      child.on("close", (code) => {
        end();
        void fs.stat(output).then(
          (s) => s.size,
          () => 0,
        ).then((size) => {
          if (late) reject(new FsError(504, `conversion took longer than ${Math.round(this.o.timeoutMs / 1000)} s`));
          else if (over === "disk") reject(new FsError(413, "the conversion used too much disk space"));
          // the file size limit (RLIMIT_FSIZE) stops the program at the output limit: that is "too large", not "failed"
          else if (over === "output" || size >= this.o.maxOutputBytes) reject(new FsError(413, `converted model too large (limit ${Math.floor(this.o.maxOutputBytes / 1048576)} MiB)`));
          else if (code !== 0) reject(new FsError(415, `could not convert this .${ext} file`));
          else resolve();
        });
      });
    });
  }

  /** Writes to the cache when possible; with an unusable cache folder the bytes are just served and not kept (the folder is tried again after a delay). */
  private async store(k: string, data: Buffer): Promise<Converted> {
    if (data.length > this.o.cacheMax) return { data };
    const fh = await this.openCache();
    if (!fh) return { data };
    try {
      // the size of what is already there is counted once, at the first store, so a restart does not forget it
      if (this.used === null) this.used = (await this.scan(fh)).reduce((n, x) => n + x.size, 0);
      const shard = k.slice(0, 2);
      await fs.mkdir(inHeld(fh, shard), { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      const rel = `${shard}/${k}.glb`;
      const tmp = `${rel}.${randomBytes(4).toString("hex")}.tmp`;
      await fs.writeFile(inHeld(fh, tmp), data, { mode: 0o600 });
      await fs.rename(inHeld(fh, tmp), inHeld(fh, rel));
      this.used += data.length;
      void this.evict();
      return { file: path.join(this.o.dir, rel) };
    } catch {
      this.retryAt = Date.now() + (this.o.retryMs ?? 60_000);
      return { data };
    } finally {
      await fh.close();
    }
  }

  private async scan(fh: { fd: number }): Promise<{ rel: string; size: number; at: number }[]> {
    const out: { rel: string; size: number; at: number }[] = [];
    for (const d of await fs.readdir(inHeld(fh)).catch(() => [] as string[])) {
      if (d.startsWith("work-") || d === "locks") continue;
      for (const n of await fs.readdir(inHeld(fh, d)).catch(() => [] as string[])) {
        if (out.length > 50_000) return out;
        const st = await fs.lstat(inHeld(fh, `${d}/${n}`)).catch(() => null);
        if (st?.isFile()) out.push({ rel: `${d}/${n}`, size: st.size, at: st.atimeMs });
      }
    }
    return out;
  }

  /** Delete the least recently used GLBs until the cache is under 80% of its ceiling. */
  async evict(): Promise<void> {
    if (this.evicting) return;
    if (this.used !== null && this.used <= this.o.cacheMax) return;
    this.evicting = true;
    const fh = await this.openCache();
    try {
      if (!fh) return;
      const all = await this.scan(fh);
      let total = all.reduce((n, x) => n + x.size, 0);
      this.used = total;
      if (total <= this.o.cacheMax) return;
      all.sort((a, b) => a.at - b.at);
      for (const x of all) {
        if (total <= this.o.cacheMax * 0.8) break;
        await fs.rm(inHeld(fh, x.rel), { force: true });
        total -= x.size;
      }
      this.used = total;
    } finally {
      await fh?.close();
      this.evicting = false;
    }
  }
}

/** The converter of an agent or hub. Its cache is the `models` folder inside the thumbnail folder (an account's own folder for a worker). */
export function makeModelConverter(cfg: Config): ModelConverter {
  const c = new ModelConverter({ ...cfg.modelConvert, dir: path.join(cfg.thumbDir, "models") });
  if (cfg.modelConvert.enabled) {
    // said once at start: conversion is on, and whether it can run
    void sandboxInfo().then((i) => {
      if (i.state !== "landlock") console.warn(`model conversion is on (FILEDECK_MODEL_CONVERT) but the sandbox is not usable here (state ${i.state}): every conversion is refused with 501 "conversion needs the sandbox"`);
    });
  }
  return c;
}

const SAFE = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cache-Control": "private, max-age=3600",
};

export function modelResponse(t: Converted): Response {
  const body = "file" in t ? (Readable.toWeb(createReadStream(t.file)) as ReadableStream) : new Uint8Array(t.data);
  return new Response(body, { status: 200, headers: { ...SAFE, "Content-Type": "model/gltf-binary" } });
}

/**
 * `GET /api/fs/model?path=`: the file converted to GLB. The file is opened the way `/api/fs/read` opens it (a path inside the root, no
 * link out of it, a regular file, readable by the account this process runs as), so a file the account may not read gives no model.
 */
export function registerModelRoutes(app: Hono, cfg: Config, converter: ModelConverter = makeModelConverter(cfg)) {
  app.get("/api/fs/model", async (c: Context) => {
    const r = resolveRead(cfg.root, c.req.query("path") ?? "");
    const fh = await openChecked(cfg.root, r.real, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new FsError(400, "not a regular file");
      const t = await converter.get(
        {
          // the version of the file: where it is, which inode, when its content and its inode last changed, and how long it is
          id: `${r.real}\0${st.ino}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.size}`,
          name: path.basename(r.real),
          size: st.size,
          // each read is its own open file description of the same inode, never a path looked up again
          open: async () => {
            const h = await fs.open(`/proc/self/fd/${fh.fd}`, "r").catch(() => fs.open(r.real, "r"));
            return h.createReadStream({ autoClose: true });
          },
        },
        c.req.raw.signal,
      );
      return modelResponse(t);
    } finally {
      await fh.close().catch(() => undefined);
    }
  });
}
