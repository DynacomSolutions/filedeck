import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { MEDIA_CSP, SANDBOXED_CSP, cspForFileRead, isNonScriptableMediaMime } from "../src/fsops.ts";
import { createSourceApp } from "../src/sources/source-app.ts";
import type { SourceBackend, SourceEntry, SourceStat } from "../src/sources/types.ts";
import { createAgent } from "../src/agent.ts";
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";

class MemMediaSource implements SourceBackend {
  readonly type = "sftp";
  private readonly files = new Map<string, Buffer>([
    ["/clip.mp4", Buffer.from("0123456789".repeat(5))],
    ["/song.mp3", Buffer.from("mp3-data")],
    ["/photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    ["/photo.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["/photo.webp", Buffer.from("RIFFxxxxWEBP")],
    ["/icon.svg", Buffer.from("<svg><script>alert(1)</script></svg>")],
    ["/page.html", Buffer.from("<b>hi</b>")],
    ["/doc.pdf", Buffer.from("%PDF-1.4")],
    ["/note.txt", Buffer.from("hello")],
    ["/blob.bin", Buffer.from([0, 1, 2])],
  ]);

  async ping(): Promise<void> {}
  async list(): Promise<SourceEntry[]> {
    return [];
  }
  async stat(p: string): Promise<SourceStat | null> {
    const b = this.files.get(p);
    return b ? { type: "file", size: b.length, mtime: 1_700_000_000_000, mode: 0o644 } : null;
  }
  async read(p: string, range?: { start: number; end: number }): Promise<Readable> {
    const b = this.files.get(p);
    if (!b) throw new Error("missing");
    return Readable.from([range ? b.subarray(range.start, range.end + 1) : b]);
  }
  async write(): Promise<number> {
    throw new Error("read-only");
  }
  async mkdir(): Promise<void> {
    throw new Error("read-only");
  }
  async rename(): Promise<void> {
    throw new Error("read-only");
  }
  async remove(): Promise<void> {
    throw new Error("read-only");
  }
  async close(): Promise<void> {}
}

test("isNonScriptableMediaMime and cspForFileRead classify media and scriptable types safely", () => {
  for (const mime of [
    "video/mp4",
    'VIDEO/MP4; codecs="avc1.42E01E"',
    "video/webm",
    "video/x-matroska",
    "audio/mpeg",
    "audio/ogg; codecs=opus",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
  ]) {
    assert.equal(isNonScriptableMediaMime(mime), true, mime);
    assert.equal(cspForFileRead(mime, false), MEDIA_CSP, `${mime} inline`);
    assert.equal(cspForFileRead(mime, true), SANDBOXED_CSP, `${mime} download`);
  }

  for (const mime of [
    "image/svg+xml",
    "IMAGE/SVG+XML; charset=utf-8",
    "image/svg",
    "image/foo+xml",
    "image/xml",
    "text/html",
    "application/xhtml+xml",
    "application/javascript",
    "application/pdf",
    "text/plain",
    "application/octet-stream",
    "application/json",
  ]) {
    assert.equal(isNonScriptableMediaMime(mime), false, mime);
    assert.equal(cspForFileRead(mime, false), SANDBOXED_CSP, `${mime} inline`);
    assert.equal(cspForFileRead(mime, true), SANDBOXED_CSP, `${mime} download`);
  }

  assert.equal(MEDIA_CSP.includes("sandbox"), false);
  assert.equal(SANDBOXED_CSP.startsWith("sandbox; "), true);
});

test("network source /api/fs/read drops sandbox only for inline non-scriptable media", async () => {
  const app = createSourceApp("src", new MemMediaSource(), {
    maxUpload: 1024 * 1024,
    maxEdit: 1024 * 1024,
    hashConcurrency: 1,
    walkMaxEntries: 100,
  });

  for (const [p, mime] of [
    ["/clip.mp4", "video/mp4"],
    ["/song.mp3", "audio/mpeg"],
    ["/photo.png", "image/png"],
    ["/photo.jpg", "image/jpeg"],
    ["/photo.webp", "image/webp"],
  ] as const) {
    const r = await app.request(`/api/fs/read?path=${encodeURIComponent(p)}`);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get("content-type"), mime, p);
    assert.equal(r.headers.get("content-security-policy"), MEDIA_CSP, p);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
    assert.equal(r.headers.get("content-disposition"), "inline", p);
    assert.equal(r.headers.get("accept-ranges"), "bytes", p);
    assert.equal(r.headers.get("access-control-allow-origin"), null, p);

    const dl = await app.request(`/api/fs/download?path=${encodeURIComponent(p)}`);
    assert.equal(dl.status, 200, `download ${p}`);
    assert.equal(dl.headers.get("content-security-policy"), SANDBOXED_CSP, `download ${p}`);
    assert.match(dl.headers.get("content-disposition") ?? "", /^attachment;/, `download ${p}`);
  }

  const part = await app.request("/api/fs/read?path=/clip.mp4", { headers: { range: "bytes=0-9" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-security-policy"), MEDIA_CSP);
  assert.equal(part.headers.get("content-range"), "bytes 0-9/50");
  assert.equal(part.headers.get("accept-ranges"), "bytes");
  assert.equal(part.headers.get("access-control-allow-origin"), null);
  assert.equal(await part.text(), "0123456789");

  for (const p of ["/icon.svg", "/page.html", "/doc.pdf", "/note.txt", "/blob.bin"]) {
    const r = await app.request(`/api/fs/read?path=${encodeURIComponent(p)}`);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get("content-security-policy"), SANDBOXED_CSP, p);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
  }
});

test("hub proxy preserves media CSP without sandbox and keeps sandbox on svg", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mediacsp-")));
  const root = path.join(tmp, "root");
  const stat = path.join(tmp, "web");
  fs.mkdirSync(root);
  fs.mkdirSync(stat);
  fs.writeFileSync(path.join(stat, "index.html"), "<!doctype html><title>t</title>");
  fs.writeFileSync(path.join(root, "clip.mp4"), "0123456789".repeat(5));
  fs.writeFileSync(path.join(root, "icon.svg"), "<svg><script>alert(1)</script></svg>");

  const open = (app: { fetch: never }) =>
    new Promise<ReturnType<typeof serve>>((res) => {
      const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0 }, () => res(s));
    });

  const agentSrv = await open(createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "t" } as never)) as never);
  const nodes = `t=http://127.0.0.1:${(agentSrv.address() as AddressInfo).port}`;
  const hubSrv = await open(createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: nodes, FILEDECK_STATIC: stat } as never)) as never);
  const base = `http://127.0.0.1:${(hubSrv.address() as AddressInfo).port}`;
  try {
    const mp4 = await fetch(`${base}/api/nodes/t/api/fs/read?path=/clip.mp4`);
    assert.equal(mp4.status, 200);
    assert.equal(mp4.headers.get("content-security-policy"), MEDIA_CSP);
    assert.equal(mp4.headers.get("cache-control"), "no-store");
    assert.equal(mp4.headers.get("x-content-type-options"), "nosniff");
    assert.equal(mp4.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(mp4.headers.get("accept-ranges"), "bytes");
    assert.equal(mp4.headers.get("content-disposition"), "inline");
    assert.equal(mp4.headers.get("access-control-allow-origin"), null);

    const part = await fetch(`${base}/api/nodes/t/api/fs/read?path=/clip.mp4`, { headers: { range: "bytes=0-9" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-security-policy"), MEDIA_CSP);
    assert.equal(part.headers.get("content-range"), "bytes 0-9/50");
    assert.equal(await part.text(), "0123456789");

    const svg = await fetch(`${base}/api/nodes/t/api/fs/read?path=/icon.svg`);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get("content-security-policy"), SANDBOXED_CSP);
  } finally {
    agentSrv.close();
    hubSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
