import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context, Hono } from "hono";
import type { Config, ModelConvertConfig } from "./config.ts";
import { FsError } from "./fsops.ts";
import { openChecked, resolveRead } from "./paths.ts";
import { UNPRIVILEGED, spawnSandboxed } from "./sandbox.ts";

/**
 * 3D models the browser cannot read by itself (USD, Blender and Unreal files) are converted to GLB on the server, and the
 * viewer then loads the GLB. Every other model format is loaded as it is by the viewer through the ordinary file read route.
 *
 * A conversion is bounded: the input size, the output size, the run time and the number of runs at once are limited, the
 * waiting line is short (429 beyond it), the converter runs at the lowest priority, with no environment, in a private work
 * folder, confined by the sandbox launcher (and as user 65534 when the agent is root), and the GLB is cached on disk
 * under a bounded folder. Nothing is installed by this code: a converter that is not on the host gives a clear 501.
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

/** Python that Blender runs: open the .blend or import the USD file, then export a GLB. The path of the script is in the work folder. */
export const BLENDER_SCRIPT = `import sys
import bpy
src, dst, ext = sys.argv[sys.argv.index("--") + 1:][:3]
if ext == "blend":
    bpy.ops.wm.open_mainfile(filepath=src)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.usd_import(filepath=src)
bpy.ops.export_scene.gltf(filepath=dst, export_format="GLB", use_selection=False)
`;

/** The command to run for a family, or null when this host has none. `found` resolves a program name to an absolute path (or null). */
export function converterFor(kind: ConvertKind, o: Pick<ModelConvertConfig, "blender" | "uasset">, found: (cmd: string) => string | null): ConverterSpec | null {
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
    args: (i, out, ext) => ["--background", "--factory-startup", "--disable-autoexec", "--noaudio", "--python-exit-code", "1", "--python", path.join(path.dirname(i), "convert.py"), "--", i, out, ext],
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
}

export interface ModelOpts extends ModelConvertConfig {
  /** cache folder; unwritable = no cache */
  dir: string;
  queue?: number;
  /** replaces the PATH search (tests) */
  find?: (cmd: string) => Promise<string | null>;
  /** changes how the converter is started (tests); gets what `spawnSandboxed` gets */
  spawn?: typeof spawnSandboxed;
}

export class ModelConverter {
  private active = 0;
  private waiting: { go: () => void; fail: (e: Error) => void }[] = [];
  private inflight = new Map<string, Promise<Converted>>();
  private failed = new Map<string, { at: number; err: FsError }>();
  private found = new Map<string, Promise<string | null>>();
  private used: number | null = null;
  private evicting = false;
  private cacheOk = true;
  constructor(private o: ModelOpts) {}

  /** The converter that would handle this file name now, or null (not a convertible type, or no converter on this host). */
  async converter(name: string): Promise<ConverterSpec | null> {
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
    return converterFor(kind, { blender: this.o.blender, uasset: this.o.uasset }, (c) => (c === want ? abs : null));
  }

  private key(i: ModelInput, conv: ConverterSpec) {
    return createHash("sha256").update(`v1\0${i.id}\0${conv.cmd}\0${convertExt(i.name)}`).digest("hex");
  }
  private file(k: string) {
    return path.join(this.o.dir, k.slice(0, 2), k + ".glb");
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

  /** The GLB of the file: from the cache, or by a bounded conversion. Rejects with FsError (501 no converter, 413 too large, 415 not convertible, 429 busy, 504 too slow). */
  async get(i: ModelInput, signal?: AbortSignal): Promise<Converted> {
    const kind = convertKind(i.name);
    const ext = convertExt(i.name);
    if (!kind) throw new FsError(415, `conversion not available for .${ext || "this type"}`);
    const conv = await this.converter(i.name);
    if (!conv) throw new FsError(501, `conversion not available for .${ext}`);
    if (i.size > this.o.maxInputBytes) throw new FsError(413, `file too large to convert (limit ${Math.floor(this.o.maxInputBytes / 1048576)} MiB)`);
    const k = this.key(i, conv);
    const f = this.file(k);
    const hit = await fs.stat(f).catch(() => null);
    if (hit) {
      const now = new Date();
      fs.utimes(f, now, hit.mtime).catch(() => undefined);
      return { file: f };
    }
    const bad = this.failed.get(k);
    if (bad && Date.now() - bad.at < 5 * 60_000) throw bad.err;
    const running = this.inflight.get(k);
    if (running) return running;
    const p = (async () => {
      const release = await this.slot(signal);
      try {
        const out = await this.run(i, conv, ext);
        return await this.store(k, out);
      } catch (e) {
        // a conversion that failed for the file (not for the line being full) is not tried again at once
        if (e instanceof FsError && (e.status === 415 || e.status === 413 || e.status === 504)) {
          this.failed.set(k, { at: Date.now(), err: e });
          if (this.failed.size > 2000) this.failed.delete(this.failed.keys().next().value as string);
        }
        throw e;
      } finally {
        release();
      }
    })();
    this.inflight.set(k, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(k);
    }
  }

  /** One conversion in a private work folder, which is removed at the end. */
  private async run(i: ModelInput, conv: ConverterSpec, ext: string): Promise<Buffer> {
    const root = typeof process.getuid === "function" && process.getuid() === 0;
    const base = this.cacheOk ? this.o.dir : os.tmpdir();
    await fs.mkdir(base, { recursive: true, mode: 0o711 }).catch(() => undefined);
    // the converter runs as another user (65534) when the agent is root: it must be able to pass through this folder to its own work
    // folder, so the folder is passable (0711) but not listable; the GLB shard folders and files below it stay private
    if (root) await fs.chmod(base, 0o711).catch(() => undefined);
    const work = await fs.mkdtemp(path.join(base, "work-"));
    try {
      await fs.chmod(work, 0o700);
      const input = path.join(work, "input." + ext);
      const output = path.join(work, "output.glb");
      for (const [n, text] of Object.entries(conv.files ?? {})) await fs.writeFile(path.join(work, n), text, { mode: 0o600 });
      // the input is copied, not shared: the converter gets only this folder, and a file that grows while it is read cannot pass the limit
      const src = await i.open();
      let seen = 0;
      src.on("data", (c: Buffer) => {
        seen += c.length;
        if (seen > this.o.maxInputBytes) src.destroy(new FsError(413, `file too large to convert (limit ${Math.floor(this.o.maxInputBytes / 1048576)} MiB)`));
      });
      try {
        await pipeline(src, createWriteStream(input, { mode: 0o600 }));
      } catch (e) {
        if (e instanceof FsError) throw e;
        throw new FsError(502, "could not read the file");
      }
      if (root) await Promise.all([work, input, ...Object.keys(conv.files ?? {}).map((n) => path.join(work, n))].map((p) => fs.chown(p, UNPRIVILEGED.uid, UNPRIVILEGED.gid)));
      await this.exec(conv, work, input, output, ext, root);
      const st = await fs.stat(output).catch(() => null);
      if (!st?.isFile() || st.size < 20) throw new FsError(415, `could not convert this .${ext} file`);
      if (st.size > this.o.maxOutputBytes) throw new FsError(413, `converted model too large (limit ${Math.floor(this.o.maxOutputBytes / 1048576)} MiB)`);
      const out = await fs.readFile(output);
      if (out.subarray(0, 4).toString("latin1") !== "glTF") throw new FsError(415, `could not convert this .${ext} file`);
      return out;
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  }

  private async exec(conv: ConverterSpec, work: string, input: string, output: string, ext: string, root: boolean): Promise<void> {
    const start = this.o.spawn ?? spawnSandboxed;
    let child;
    try {
      child = await start(conv.cmd, conv.args(input, output, ext), {
        readWrite: [work],
        // the program's own folder (and where a link to it leads), for a converter that does not live in a system folder
        readExec: [...new Set([path.dirname(conv.cmd), path.dirname(await fs.realpath(conv.cmd).catch(() => conv.cmd))])],
        cwd: work,
        env: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: work, TMPDIR: work, LANG: "C" },
        stdio: ["ignore", "ignore", "ignore"],
        ...(root ? UNPRIVILEGED : {}),
      });
    } catch (e) {
      if (e instanceof FsError) throw e;
      throw new FsError(502, "model converter unavailable");
    }
    // the lowest CPU priority, so a conversion never slows the file service
    try {
      if (child.pid) os.setPriority(child.pid, 19);
    } catch {
      /* the process already ended */
    }
    await new Promise<void>((resolve, reject) => {
      let over = false;
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        child.kill("SIGKILL");
      }, this.o.timeoutMs);
      // the output file is watched while the converter writes it: past the limit the converter is stopped
      const watch = setInterval(() => {
        fs.stat(output).then((s) => {
          if (s.size > this.o.maxOutputBytes) {
            over = true;
            child.kill("SIGKILL");
          }
        }, () => undefined);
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
        if (late) reject(new FsError(504, `conversion took longer than ${Math.round(this.o.timeoutMs / 1000)} s`));
        else if (over) reject(new FsError(413, `converted model too large (limit ${Math.floor(this.o.maxOutputBytes / 1048576)} MiB)`));
        else if (code !== 0) reject(new FsError(415, `could not convert this .${ext} file`));
        else resolve();
      });
    });
  }

  /** Writes to the cache when possible; with an unwritable cache folder the bytes are just served and not kept. */
  private async store(k: string, data: Buffer): Promise<Converted> {
    const f = this.file(k);
    if (this.cacheOk && data.length <= this.o.cacheMax) {
      try {
        await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
        const tmp = f + "." + randomBytes(4).toString("hex") + ".tmp";
        await fs.writeFile(tmp, data, { mode: 0o600 });
        await fs.rename(tmp, f);
        this.used = (this.used ?? 0) + data.length;
        void this.evict();
        return { file: f };
      } catch {
        this.cacheOk = false;
      }
    }
    return { data };
  }

  private async scan(): Promise<{ f: string; size: number; at: number }[]> {
    const out: { f: string; size: number; at: number }[] = [];
    for (const d of await fs.readdir(this.o.dir).catch(() => [] as string[])) {
      if (d.startsWith("work-")) continue;
      const dd = path.join(this.o.dir, d);
      for (const n of await fs.readdir(dd).catch(() => [] as string[])) {
        if (out.length > 50_000) return out;
        const f = path.join(dd, n);
        const st = await fs.stat(f).catch(() => null);
        if (st?.isFile()) out.push({ f, size: st.size, at: st.atimeMs });
      }
    }
    return out;
  }

  /** Delete the least recently used GLBs until the cache is under 80% of its ceiling. */
  async evict(): Promise<void> {
    if (this.evicting) return;
    if (this.used !== null && this.used <= this.o.cacheMax) return;
    this.evicting = true;
    try {
      const all = await this.scan();
      let total = all.reduce((n, x) => n + x.size, 0);
      this.used = total;
      if (total <= this.o.cacheMax) return;
      all.sort((a, b) => a.at - b.at);
      for (const x of all) {
        if (total <= this.o.cacheMax * 0.8) break;
        await fs.rm(x.f, { force: true });
        total -= x.size;
      }
      this.used = total;
    } finally {
      this.evicting = false;
    }
  }
}

/** The converter of an agent or hub. Its cache is the `models` folder inside the thumbnail folder (an account's own folder for a worker). */
export function makeModelConverter(cfg: Config): ModelConverter {
  return new ModelConverter({ ...cfg.modelConvert, dir: path.join(cfg.thumbDir, "models") });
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
          id: `${r.real}\0${st.mtimeMs}\0${st.size}`,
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
