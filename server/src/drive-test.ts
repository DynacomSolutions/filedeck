import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants as C } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { Config } from "./config.ts";
import * as ops from "./fsops.ts";
import type { JobCtl, Jobs } from "./jobs.ts";
import { resolveWrite } from "./paths.ts";
import { jobMayWrite } from "./readonly.ts";

export interface DriveTestSample {
  offsetMb: number;
  writeMBps: number;
}

export interface DriveTestResult {
  path: string;
  sizeBytes: number;
  freeBytesBefore: number;
  writeMBps: number;
  readMBps: number;
  random4kIops: number;
  legitimate: boolean;
  verifiedBlocks: number;
  corruptBlocks: number;
  firstCorruptOffset: number | null;
  fillCurve: DriveTestSample[];
  elapsedMs: number;
}

export interface DriveTestOptions {
  sizeMb?: number;
  blockKb?: number;
  randomReads?: number;
}

const MIN_SIZE_MB = 1;
const MAX_SIZE_MB = 4096;
const DEFAULT_SIZE_MB = 64;
const DEFAULT_BLOCK_KB = 1024; // 1 MiB sequential chunks
const DEFAULT_RANDOM_READS = 256;

/** Fill `buf` with deterministic, non-compressible, per-run + per-block AES-128-CTR keystream so fake/wrapping/zeroing drives are caught at native speed. */
export function fillPattern(buf: Buffer, nonce: Buffer, blockIndex: number): void {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(blockIndex >>> 0, 12);
  const cipher = crypto.createCipheriv("aes-128-ctr", nonce, iv);
  buf.fill(0);
  const out = cipher.update(buf);
  out.copy(buf);
}

export async function runDriveTest(root: string, readOnly: string[], virtualDir: string, opts: DriveTestOptions = {}, ctl?: JobCtl): Promise<DriveTestResult> {
  const tStart = performance.now();
  const sizeMb = opts.sizeMb ?? DEFAULT_SIZE_MB;
  if (!Number.isFinite(sizeMb) || sizeMb < MIN_SIZE_MB || sizeMb > MAX_SIZE_MB) {
    throw new ops.FsError(400, `sizeMb must be between ${MIN_SIZE_MB} and ${MAX_SIZE_MB}`);
  }
  const blockKb = Math.max(4, Math.min(4096, Math.floor(opts.blockKb ?? DEFAULT_BLOCK_KB)));
  const blockSize = blockKb * 1024;
  const sizeBytes = Math.max(blockSize, Math.floor((sizeMb * 1024 * 1024) / blockSize) * blockSize);
  const totalBlocks = sizeBytes / blockSize;
  const randomReads = Math.max(0, Math.min(4096, Math.floor(opts.randomReads ?? DEFAULT_RANDOM_READS)));

  const r = resolveWrite(root, virtualDir);
  const st = await fs.stat(r.real);
  if (!st.isDirectory()) throw new ops.FsError(400, "path must be a directory");
  if (!jobMayWrite(root, readOnly, r.real, { contains: false })) {
    throw new ops.FsError(403, "read-only volume");
  }

  const sf = await fs.statfs(r.real);
  const freeBytesBefore = Number(sf.bavail) * Number(sf.bsize);
  if (sizeBytes > freeBytesBefore * 0.8) {
    throw new ops.FsError(400, `insufficient free space: requested ${sizeBytes} bytes, safe limit is ${Math.floor(freeBytesBefore * 0.8)} bytes`);
  }

  const nonce = crypto.randomBytes(16);
  const tmpName = `.filedeck-drive-test-${nonce.toString("hex").slice(0, 12)}.tmp`;
  const tmpPath = path.join(r.real, tmpName);
  const writeBuf = Buffer.allocUnsafe(blockSize);
  const readBuf = Buffer.allocUnsafe(blockSize);
  const expectedBuf = Buffer.allocUnsafe(blockSize);
  const fillCurve: DriveTestSample[] = [];

  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(tmpPath, C.O_CREAT | C.O_EXCL | C.O_RDWR | C.O_NOFOLLOW, 0o600);

    // 1. Sequential write + fill curve
    const sampleEvery = Math.max(1, Math.floor(totalBlocks / 8));
    let segStart = performance.now();
    let segBytes = 0;
    const w0 = performance.now();
    for (let i = 0; i < totalBlocks; i++) {
      if (ctl?.signal.aborted) throw new ops.FsError(400, "canceled");
      fillPattern(writeBuf, nonce, i);
      let off = 0;
      while (off < blockSize) {
        const res = await fh.write(writeBuf, off, blockSize - off, i * blockSize + off);
        off += res.bytesWritten;
      }
      segBytes += blockSize;
      if ((i + 1) % sampleEvery === 0 || i === totalBlocks - 1) {
        const now = performance.now();
        const sec = Math.max(0.0001, (now - segStart) / 1000);
        fillCurve.push({
          offsetMb: Number((((i + 1) * blockSize) / (1024 * 1024)).toFixed(2)),
          writeMBps: Number((segBytes / (1024 * 1024) / sec).toFixed(2)),
        });
        segStart = now;
        segBytes = 0;
        if (ctl) Object.assign(ctl.progress, { bytes: (i + 1) * blockSize, totalBytes: sizeBytes, entries: i + 1, totalEntries: totalBlocks, current: "write" });
      }
    }
    await fh.sync();
    const writeSec = Math.max(0.0001, (performance.now() - w0) / 1000);
    const writeMBps = Number((sizeBytes / (1024 * 1024) / writeSec).toFixed(2));

    // 2. Sequential read + legitimacy verification
    let verifiedBlocks = 0;
    let corruptBlocks = 0;
    let firstCorruptOffset: number | null = null;
    const r0 = performance.now();
    for (let i = 0; i < totalBlocks; i++) {
      if (ctl?.signal.aborted) throw new ops.FsError(400, "canceled");
      let off = 0;
      while (off < blockSize) {
        const res = await fh.read(readBuf, off, blockSize - off, i * blockSize + off);
        if (res.bytesRead === 0) break;
        off += res.bytesRead;
      }
      fillPattern(expectedBuf, nonce, i);
      if (off === blockSize && readBuf.equals(expectedBuf)) {
        verifiedBlocks++;
      } else {
        corruptBlocks++;
        if (firstCorruptOffset === null) firstCorruptOffset = i * blockSize;
      }
      if ((i + 1) % sampleEvery === 0 || i === totalBlocks - 1) {
        if (ctl) Object.assign(ctl.progress, { bytes: (i + 1) * blockSize, totalBytes: sizeBytes, entries: i + 1, totalEntries: totalBlocks, current: "verify" });
      }
    }
    const readSec = Math.max(0.0001, (performance.now() - r0) / 1000);
    const readMBps = Number((sizeBytes / (1024 * 1024) / readSec).toFixed(2));

    // 3. Random 4K read IOPS
    let random4kIops = 0;
    if (randomReads > 0 && sizeBytes >= 4096) {
      const pages = Math.floor(sizeBytes / 4096);
      const pageBuf = Buffer.allocUnsafe(4096);
      const i0 = performance.now();
      for (let i = 0; i < randomReads; i++) {
        if (ctl?.signal.aborted) throw new ops.FsError(400, "canceled");
        const page = Math.floor(Math.random() * pages);
        await fh.read(pageBuf, 0, 4096, page * 4096);
      }
      const iSec = Math.max(0.0001, (performance.now() - i0) / 1000);
      random4kIops = Math.round(randomReads / iSec);
    }

    return {
      path: r.virtual,
      sizeBytes,
      freeBytesBefore,
      writeMBps,
      readMBps,
      random4kIops,
      legitimate: corruptBlocks === 0 && verifiedBlocks === totalBlocks,
      verifiedBlocks,
      corruptBlocks,
      firstCorruptOffset,
      fillCurve,
      elapsedMs: Math.round(performance.now() - tStart),
    };
  } finally {
    await fh?.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

export function registerDriveTestRoutes(app: Hono, cfg: Config, jobs: Jobs): void {
  app.post("/api/jobs/drive-test", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { path?: unknown; sizeMb?: unknown; blockKb?: unknown; randomReads?: unknown } | null;
    if (!body || typeof body.path !== "string") throw new ops.FsError(400, "path must be a string");
    const sizeMb = body.sizeMb === undefined ? DEFAULT_SIZE_MB : Number(body.sizeMb);
    const blockKb = body.blockKb === undefined ? DEFAULT_BLOCK_KB : Number(body.blockKb);
    const randomReads = body.randomReads === undefined ? DEFAULT_RANDOM_READS : Number(body.randomReads);
    if (!Number.isFinite(sizeMb) || sizeMb < MIN_SIZE_MB || sizeMb > MAX_SIZE_MB) {
      throw new ops.FsError(400, `sizeMb must be between ${MIN_SIZE_MB} and ${MAX_SIZE_MB}`);
    }
    // Validate directory & read-only upfront before enqueuing
    const r = resolveWrite(cfg.root, body.path);
    const st = await fs.stat(r.real);
    if (!st.isDirectory()) throw new ops.FsError(400, "path must be a directory");
    if (!jobMayWrite(cfg.root, cfg.readOnly, r.real, { contains: false })) {
      throw new ops.FsError(403, "read-only volume");
    }
    const v = jobs.create(
      "drive-test",
      `Drive test ${r.virtual} (${sizeMb} MiB)`,
      (ctl) => runDriveTest(cfg.root, cfg.readOnly, r.virtual, { sizeMb, blockKb, randomReads }, ctl),
    );
    return c.json(v, 202);
  });
}
