import assert from "node:assert/strict";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { SIBLING_BASE, manager } from "../src/modelLoaders";

// node has no page origin, so the read route is given an absolute address here
const ORIGIN = "http://page.test";

/** What the page would fetch while a loader reads a glTF, with the app's own URL rule on its loading manager. */
async function fetched(gltf: object): Promise<{ urls: string[]; error: string | null }> {
  const urls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const u = typeof input === "string" ? input : String((input as Request).url ?? input);
    urls.push(u);
    return u.startsWith("data:") ? new Response(new Uint8Array(0)) : new Response("no", { status: 404 });
  }) as typeof fetch;
  try {
    const mgr = await manager({ url: `${ORIGIN}/api/nodes/n/api/fs/read?path=%2Fm%2Fa.gltf`, modelPath: "/m/a.gltf", resolve: (p) => `${ORIGIN}/api/nodes/n/api/fs/read?path=${encodeURIComponent(p)}` });
    let error: string | null = null;
    await new GLTFLoader(mgr).parseAsync(JSON.stringify(gltf), SIBLING_BASE).catch((e: Error) => (error = e.message));
    return { urls, error };
  } finally {
    globalThis.fetch = real;
  }
}

const base = (uri: string) => ({
  asset: { version: "2.0" },
  buffers: [{ uri, byteLength: 12 }],
  bufferViews: [{ buffer: 0, byteLength: 12 }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3" }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  nodes: [{ mesh: 0 }],
  scenes: [{ nodes: [0] }],
  scene: 0,
});

test("a glTF whose buffer is an absolute https URL fetches nothing from there", async () => {
  for (const uri of ["https://evil.example/a.bin", "//evil.example/a.bin", "http://127.0.0.1:8080/x"]) {
    const r = await fetched(base(uri));
    assert.ok(r.error, `${uri} did not load`);
    assert.deepEqual(r.urls.filter((u) => !u.startsWith("data:")), [], `${uri}: nothing but data URLs was fetched, got ${r.urls.join(", ")}`);
  }
});

test("a glTF whose buffer is a same-origin /api path is read only as a file of the same node, never as that URL", async () => {
  const r = await fetched(base("/api/nodes/other/api/fs/read?path=%2Fetc%2Fpasswd"));
  assert.ok(r.error);
  for (const u of r.urls.filter((x) => !x.startsWith("data:"))) {
    assert.ok(u.startsWith(ORIGIN + "/api/nodes/n/api/fs/read?path=%2F"), `only the read route of the model's own node: ${u}`);
  }
});

test("a glTF whose buffer is next to it is read through the read route of the same node", async () => {
  const r = await fetched(base("a.bin"));
  assert.ok(r.urls.includes("http://page.test/api/nodes/n/api/fs/read?path=%2Fm%2Fa.bin"), r.urls.join(", "));
  const up = await fetched(base("../../../etc/passwd"));
  assert.deepEqual(up.urls.filter((u) => !u.startsWith("data:")), [], "a path that climbs out of the root is not fetched");
});
