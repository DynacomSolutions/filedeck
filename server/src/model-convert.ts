import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { constants as C } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import type { Config } from "./config.ts";
import * as ops from "./fsops.ts";
import { resolveInRoot } from "./paths.ts";

export const CONVERTIBLE_EXTS = new Set([".usd", ".usda", ".usdc", ".blend", ".uasset"]);
const GLB_MAGIC = 0x46546c67; // "glTF" little-endian

export interface ModelConvertOptions {
  enabled: boolean;
  /** Converter binary (e.g. `blender` or a custom converter taking `<input> <output.glb>`). */
  binary: string;
  /** Private base directory for per-job 0700 work dirs (created mode 0700). */
  workBase?: string;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  inputTimeoutMs?: number;
  convertTimeoutMs?: number;
  maxConcurrent?: number;
  /** Custom spawn arguments builder for tests or non-blender converters. */
  buildArgs?: (inputPath: string, outputPath: string, scriptPath: string) => string[];
}

const DEFAULT_MAX_INPUT = 256 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT = 128 * 1024 * 1024;
const DEFAULT_INPUT_TIMEOUT_MS = 30_000;
const DEFAULT_CONVERT_TIMEOUT_MS = 60_000;

const BLENDER_EXPORT_SCRIPT = `
import os, sys, bpy
argv = sys.argv[sys.argv.index("--") + 1:]
inp, out = argv[0], argv[1]
ext = os.path.splitext(inp)[1].lower()
bpy.ops.wm.read_factory_settings(use_empty=True)
if ext == ".blend":
    bpy.ops.wm.open_mainfile(filepath=inp, load_ui=False, use_scripts=False)
elif ext in (".usd", ".usda", ".usdc"):
    bpy.ops.wm.usd_import(filepath=inp)
else:
    raise RuntimeError(f"unsupported format: {ext}")
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")
`;

/** Copy from an already-opened pinned FileHandle with a strict byte cap and wall-clock deadline. */
async function copyPinnedWithDeadline(src: fs.FileHandle, destPath: string, maxBytes: number, deadlineMs: number): Promise<number> {
  const dst = await fs.open(destPath, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  const buf = Buffer.allocUnsafe(256 * 1024);
  const stopAt = Date.now() + deadlineMs;
  let total = 0;
  try {
    for (;;) {
      if (Date.now() > stopAt) throw new ops.FsError(504, "input copy timed out");
      const { bytesRead } = await src.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new ops.FsError(413, "model file exceeds conversion size limit");
      let off = 0;
      while (off < bytesRead) {
        const w = await dst.write(buf, off, bytesRead - off);
        off += w.bytesWritten;
      }
    }
    return total;
  } finally {
    await dst.close().catch(() => undefined);
  }
}

export class ModelConverter {
  private active = 0;

  constructor(private readonly opts: ModelConvertOptions) {}

  async convertToGlb(root: string, virtualPath: string, signal?: AbortSignal): Promise<Buffer> {
    if (!this.opts.enabled) throw new ops.FsError(501, "server model conversion is disabled");
    const ext = path.posix.extname(virtualPath).toLowerCase();
    if (!CONVERTIBLE_EXTS.has(ext)) throw new ops.FsError(400, `format ${ext || "(none)"} does not use server conversion`);

    const maxConcurrent = Math.max(1, this.opts.maxConcurrent ?? 1);
    if (this.active >= maxConcurrent) throw new ops.FsError(503, "model converter is busy; try again shortly");
    this.active++;

    const r = resolveInRoot(root, virtualPath, { followFinal: false });
    const maxInput = this.opts.maxInputBytes ?? DEFAULT_MAX_INPUT;
    const maxOutput = this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const inputTimeoutMs = this.opts.inputTimeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS;
    const convertTimeoutMs = this.opts.convertTimeoutMs ?? DEFAULT_CONVERT_TIMEOUT_MS;

    let srcFh: fs.FileHandle | undefined;
    let workDir: string | undefined;
    try {
      // Open source with O_NOFOLLOW so symlinks cannot escape or swap mid-read
      srcFh = await fs.open(r.real, C.O_RDONLY | C.O_NOFOLLOW);
      const st = await srcFh.stat();
      if (!st.isFile()) throw new ops.FsError(400, "model path must be a regular file");
      if (st.size > maxInput) throw new ops.FsError(413, "model file exceeds conversion size limit");

      const base = this.opts.workBase ?? path.join(os.tmpdir(), `filedeck-mconv-${process.pid}`);
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      await fs.chmod(base, 0o700).catch(() => undefined);
      workDir = await fs.mkdtemp(path.join(base, "job-"));
      await fs.chmod(workDir, 0o700);

      const inputFile = path.join(workDir, `input${ext}`);
      const outputFile = path.join(workDir, "output.glb");
      const scriptFile = path.join(workDir, "export.py");

      await copyPinnedWithDeadline(srcFh, inputFile, maxInput, inputTimeoutMs);
      await srcFh.close();
      srcFh = undefined;

      await fs.writeFile(scriptFile, BLENDER_EXPORT_SCRIPT, { mode: 0o600 });

      const args = this.opts.buildArgs
        ? this.opts.buildArgs(inputFile, outputFile, scriptFile)
        : ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", scriptFile, "--", inputFile, outputFile];

      await this.runIsolated(this.opts.binary, args, workDir, convertTimeoutMs, signal);

      // Read output with O_NOFOLLOW so a malicious converter cannot replace output.glb with a symlink to host files
      const outFh = await fs.open(outputFile, C.O_RDONLY | C.O_NOFOLLOW);
      try {
        const ost = await outFh.stat();
        if (!ost.isFile()) throw new ops.FsError(502, "converter output is not a regular file");
        if (ost.size < 12 || ost.size > maxOutput) throw new ops.FsError(502, "converter output size is invalid");
        const buf = Buffer.allocUnsafe(ost.size);
        let read = 0;
        while (read < ost.size) {
          const res = await outFh.read(buf, read, ost.size - read, read);
          if (res.bytesRead === 0) break;
          read += res.bytesRead;
        }
        if (read !== ost.size || buf.readUInt32LE(0) !== GLB_MAGIC) {
          throw new ops.FsError(502, "converter did not produce a valid GLB file");
        }
        return buf;
      } finally {
        await outFh.close().catch(() => undefined);
      }
    } finally {
      this.active--;
      await srcFh?.close().catch(() => undefined);
      if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private runIsolated(bin: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      // Spawn in its own process group (detached: true) so timeout/cancel/exit kills the entire tree via -pid.
      const child = spawn(bin, args, {
        cwd,
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8" },
      });
      let stderr = "";
      child.stderr?.on("data", (d: Buffer) => {
        if (stderr.length < 4096) stderr += d.toString("utf8");
      });
      let settled = false;
      const killGroup = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already exited */
          }
        }
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        killGroup();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => finish(new ops.FsError(499 as 400, "conversion canceled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => finish(new ops.FsError(504, "model conversion timed out")), timeoutMs);
      timer.unref();

      child.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") finish(new ops.FsError(501, `model converter binary not found: ${bin}`));
        else finish(new ops.FsError(502, `model converter failed to start: ${e.message}`));
      });
      child.on("exit", (code, sig) => {
        if (code === 0) finish();
        else finish(new ops.FsError(502, `model conversion failed (${sig ?? code})${stderr.trim() ? ": " + stderr.trim().slice(0, 200) : ""}`));
      });
    });
  }
}

export function registerModelConvertRoutes(app: Hono, cfg: Config, converter = new ModelConverter({ enabled: cfg.modelConvert, binary: cfg.modelConvertBin })): void {
  app.get("/api/fs/model-glb", async (c) => {
    const p = c.req.query("path") ?? "";
    if (!p) throw new ops.FsError(400, "path is required");
    const glb = await converter.convertToGlb(cfg.root, p, c.req.raw.signal);
    return new Response(new Uint8Array(glb), {
      status: 200,
      headers: {
        "Content-Type": "model/gltf-binary",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
