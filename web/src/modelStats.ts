// Numbers shown in the 3D viewer: triangles, vertices and the bounding box of a loaded model. three.js core only, so it runs in tests too.
import { Box3, InstancedMesh, Mesh, Vector3, type BufferGeometry, type Object3D } from "three";

export interface ModelStats {
  triangles: number;
  vertices: number;
  meshes: number;
  /** corners of the bounding box, in model units */
  min: [number, number, number];
  max: [number, number, number];
  /** width, height, depth */
  size: [number, number, number];
}

const triangleCount = (g: BufferGeometry): number => {
  const pos = g.getAttribute("position");
  if (!pos) return 0;
  return Math.floor((g.getIndex()?.count ?? pos.count) / 3);
};

/** Count what is drawn under `root` and measure it. An instanced mesh counts once per instance. */
export function modelStats(root: Object3D): ModelStats {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!(o as Mesh).isMesh) return;
    const m = o as Mesh;
    const n = m.isMesh && (m as InstancedMesh).isInstancedMesh ? (m as InstancedMesh).count : 1;
    meshes++;
    triangles += triangleCount(m.geometry) * n;
    vertices += (m.geometry.getAttribute("position")?.count ?? 0) * n;
  });
  const box = new Box3().setFromObject(root);
  const empty = box.isEmpty();
  const size = empty ? new Vector3() : box.getSize(new Vector3());
  const tri = (v: Vector3): [number, number, number] => [v.x, v.y, v.z];
  return { triangles, vertices, meshes, min: empty ? [0, 0, 0] : tri(box.min), max: empty ? [0, 0, 0] : tri(box.max), size: tri(size) };
}

/** A count as a short text: 1234 -> "1,234", 2 500 000 -> "2.5 M". */
export function fmtCount(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "") + " M";
  return n.toLocaleString("en-GB");
}

/** A length in model units with 3 significant digits. */
export function fmtUnits(v: number): string {
  if (v === 0) return "0";
  const a = Math.abs(v);
  return a >= 1000 || a < 0.01 ? v.toExponential(2) : Number(v.toPrecision(3)).toString();
}
