import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial, PlaneGeometry } from "three";
import { fmtCount, fmtUnits, modelStats } from "../src/modelStats";

test("triangles, vertices and bounds of a model", () => {
  const root = new Group();
  const box = new Mesh(new BoxGeometry(2, 4, 6), new MeshBasicMaterial()); // indexed: 12 triangles, 24 vertices
  box.position.set(10, 0, 0);
  const quad = new Mesh(new PlaneGeometry(1, 1).toNonIndexed(), new MeshBasicMaterial()); // 2 triangles, 6 vertices
  root.add(box, quad);
  const s = modelStats(root);
  assert.equal(s.triangles, 14);
  assert.equal(s.vertices, 30);
  assert.equal(s.meshes, 2);
  assert.deepEqual(s.min, [-0.5, -2, -3]);
  assert.deepEqual(s.max, [11, 2, 3]);
  assert.deepEqual(s.size, [11.5, 4, 6]);
});

test("an instanced mesh counts every instance, and an empty group measures nothing", () => {
  const inst = new InstancedMesh(new PlaneGeometry(1, 1), new MeshBasicMaterial(), 5);
  assert.equal(modelStats(inst).triangles, 10);
  const none = modelStats(new Group());
  assert.equal(none.triangles, 0);
  assert.deepEqual(none.size, [0, 0, 0]);
});

test("counts and lengths read short", () => {
  assert.equal(fmtCount(999), "999");
  assert.equal(fmtCount(1234), "1,234");
  assert.equal(fmtCount(2_500_000), "2.5 M");
  assert.equal(fmtCount(12_000_000), "12 M");
  assert.equal(fmtUnits(0), "0");
  assert.equal(fmtUnits(1.23456), "1.23");
  assert.equal(fmtUnits(12345), "1.23e+4");
  assert.equal(fmtUnits(0.001), "1.00e-3");
});
