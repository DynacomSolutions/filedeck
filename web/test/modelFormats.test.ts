import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_EXT, NOTHING, allowedUrl, isModelName, modelFormat, siblingPath } from "../src/modelFormats";
import { previewKind } from "../src/previewKind";

test("every format the viewer reads has a reader, and the server converts the rest", () => {
  const direct = { glb: "gltf", gltf: "gltf", fbx: "fbx", obj: "obj", stl: "stl", ply: "ply", usdz: "usd", "3mf": "3mf", dae: "dae", "3ds": "3ds" } as const;
  for (const [ext, loader] of Object.entries(direct)) assert.deepEqual(modelFormat(`Model.${ext.toUpperCase()}`), { how: "direct", ext, loader });
  for (const ext of ["usd", "usda", "usdc"]) assert.deepEqual(modelFormat(`a.${ext}`), { how: "convert", ext, fallback: "usd" });
  for (const ext of ["blend", "uasset"]) assert.deepEqual(modelFormat(`a.${ext}`), { how: "convert", ext });
  assert.equal(MODEL_EXT.length, 15);
});

test("names that are not models", () => {
  for (const n of ["a.txt", "a.mtl", "a.bin", "a.blend1", "obj", ".obj", ".usd", "a.", "a.constructor", "a.__proto__", ""]) assert.equal(isModelName(n), false, n);
  assert.equal(isModelName("/dir.with.dots/a.glb"), true);
});

test("a model gets the 3D viewer before the archive and text checks", () => {
  for (const n of ["a.3mf", "a.usdz", "a.obj", "a.stl", "a.ply", "a.dae", "a.gltf", "a.blend"]) assert.equal(previewKind(n, 10), "model", n);
  assert.equal(previewKind("notes.txt", 10), "text");
  assert.equal(previewKind("a.zip", 10), "archive");
});

test("files a model names are found next to it, and only there", () => {
  assert.equal(siblingPath("/m/a.obj", "a.mtl"), "/m/a.mtl");
  assert.equal(siblingPath("/m/a.obj", "./tex/wood%20dark.png"), "/m/tex/wood dark.png");
  assert.equal(siblingPath("/m/sub/a.gltf", "../tex/b.png"), "/m/tex/b.png");
  assert.equal(siblingPath("/a.obj", "x.png?v=2#frag"), "/x.png");
  assert.equal(siblingPath("/m/a.fbx", "C:\\tex\\wood.png"), null, "a Windows drive path");
  assert.equal(siblingPath("/m/a.fbx", "tex\\wood.png"), "/m/tex/wood.png");
  assert.equal(siblingPath("/a.obj", "../x.png"), null, "climbing out of the root");
  assert.equal(siblingPath("/a.obj", "https://evil.example/x.png"), null);
  assert.equal(siblingPath("/a.obj", "//evil.example/x.png"), null);
  assert.equal(siblingPath("/a.obj", "data:image/png;base64,AAAA"), null);
  assert.equal(siblingPath("/a.obj", "blob:abc"), null);
  assert.equal(siblingPath("/a.obj", "%zz"), null);
  assert.equal(siblingPath("/a.obj", ""), null);
});

test("a loader may fetch only files next to the model, blob and data URLs, and the model itself", () => {
  const url = "/api/nodes/n/api/fs/read?path=%2Fm%2Fa.gltf";
  const resolve = (p: string) => `/api/nodes/n/api/fs/read?path=${encodeURIComponent(p)}`;
  const rule = (u: string) => allowedUrl(u, url, "/m/a.gltf", resolve);
  assert.equal(rule("fdsib:/a.bin"), resolve("/m/a.bin"));
  assert.equal(rule("fdsib:/tex/a%20b.png"), resolve("/m/tex/a b.png"));
  assert.equal(rule(url), url);
  assert.equal(rule("blob:https://x/1"), "blob:https://x/1");
  assert.equal(rule("data:image/png;base64,AA"), "data:image/png;base64,AA");
  for (const bad of ["fdsib:/../../x.bin", "https://evil.example/a.bin", "http://127.0.0.1/a", "//evil.example/a", "/api/nodes/n/api/fs/read?path=%2Fetc%2Fpasswd", "file:///etc/passwd", "ftp://x/a", "tex/a.png", "javascript:alert(1)"]) assert.equal(rule(bad), NOTHING, bad);
});
