// The browser-side readers of the 3D viewer. Every reader is loaded on demand (its own chunk), so none is in the main bundle.
// A model file is fetched here (with the page's own credentials) and handed to its loader as bytes; the other files it names
// (a material library, textures, a .bin) are fetched through the loading manager, whose URL modifier maps each one to the file read
// route of the same node and refuses anything that is not a plain relative path (see siblingPath).
import type { LoadingManager, Object3D } from "three";
import { siblingPath, type ModelLoaderId } from "./modelFormats";

/** Where a loader looks for the files that sit next to the model: a made-up base that the URL modifier maps to the read route. */
export const SIBLING_BASE = "fdsib:/";
/** What a refused or unmapped sibling is fetched as: an empty file, which the loaders report as a missing texture. */
const NOTHING = "data:application/octet-stream;base64,";

export interface ModelRequest {
  loader: ModelLoaderId;
  /** the URL of the model bytes (the read route, or the converted GLB) */
  url: string;
  /** virtual path of the model file, which siblings are found next to */
  modelPath: string;
  /** the URL that reads a virtual path of the same node (file read route) */
  resolve: (virtualPath: string) => string;
  signal: AbortSignal;
  /** 0..1 while the length is known, null when it is not */
  onProgress?: (fraction: number | null) => void;
}

/** The error of a failed request, with the server's own message when it sent one. */
export class ModelHttpError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Read a response body into one buffer, reporting progress. */
export async function fetchBytes(url: string, signal: AbortSignal, onProgress?: (f: number | null) => void): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (typeof j.error === "string" && j.error) msg = j.error;
    } catch {
      /* not JSON: keep the status */
    }
    throw new ModelHttpError(msg, res.status);
  }
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(total ? Math.min(1, got / total) : null);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out.buffer;
}

const text = (b: ArrayBuffer) => new TextDecoder().decode(b);

async function manager(req: ModelRequest): Promise<LoadingManager> {
  const { LoadingManager } = await import("three");
  const m = new LoadingManager();
  m.setURLModifier((u) => {
    if (!u.startsWith(SIBLING_BASE)) return u; // the model itself, blob: and data: URLs the loaders make
    const p = siblingPath(req.modelPath, u.slice(SIBLING_BASE.length));
    return p ? req.resolve(p) : NOTHING;
  });
  return m;
}

/** Default surface of a model that has no material of its own (STL, PLY): follows the app's accent colour family, kept neutral. */
async function plainMaterial(vertexColors: boolean) {
  const { MeshStandardMaterial } = await import("three");
  return new MeshStandardMaterial({ color: vertexColors ? 0xffffff : 0xaeb4bd, metalness: 0.15, roughness: 0.55, vertexColors, side: 2 });
}

/** Load the model of the request into one three.js object. Rejects with the loader's own error; the viewer shows its message. */
export async function loadModel(req: ModelRequest): Promise<Object3D> {
  const three = await import("three");
  const bytes = await fetchBytes(req.url, req.signal, req.onProgress);
  const mgr = await manager(req);
  switch (req.loader) {
    case "gltf": {
      const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([import("three/examples/jsm/loaders/GLTFLoader.js"), import("three/examples/jsm/libs/meshopt_decoder.module.js")]);
      const loader = new GLTFLoader(mgr);
      loader.setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.parseAsync(bytes, SIBLING_BASE);
      return gltf.scene;
    }
    case "fbx": {
      const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
      return new FBXLoader(mgr).parse(bytes, SIBLING_BASE);
    }
    case "obj": {
      const [{ OBJLoader }, { MTLLoader }] = await Promise.all([import("three/examples/jsm/loaders/OBJLoader.js"), import("three/examples/jsm/loaders/MTLLoader.js")]);
      const src = text(bytes);
      const loader = new OBJLoader(mgr);
      const lib = /^[ \t]*mtllib[ \t]+(.+?)[ \t]*$/m.exec(src)?.[1];
      const libPath = lib ? siblingPath(req.modelPath, lib) : null;
      if (libPath) {
        try {
          const mtl = new MTLLoader(mgr);
          mtl.setResourcePath(SIBLING_BASE);
          const materials = mtl.parse(text(await fetchBytes(req.resolve(libPath), req.signal)), SIBLING_BASE);
          materials.preload();
          loader.setMaterials(materials);
        } catch (e) {
          if (req.signal.aborted) throw e; // a missing material library is not an error: the model shows with the default surface
        }
      }
      return loader.parse(src);
    }
    case "stl": {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      const geometry = new STLLoader(mgr).parse(bytes);
      if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
      return new three.Mesh(geometry, await plainMaterial(!!geometry.getAttribute("color")));
    }
    case "ply": {
      const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
      const geometry = new PLYLoader(mgr).parse(bytes);
      const colours = !!geometry.getAttribute("color");
      if (!geometry.getIndex()) {
        // no faces: a point cloud
        return new three.Points(geometry, new three.PointsMaterial({ size: 0.01, sizeAttenuation: true, vertexColors: colours, color: colours ? 0xffffff : 0xaeb4bd }));
      }
      if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
      return new three.Mesh(geometry, await plainMaterial(colours));
    }
    case "3mf": {
      const { ThreeMFLoader } = await import("three/examples/jsm/loaders/3MFLoader.js");
      return new ThreeMFLoader(mgr).parse(bytes);
    }
    case "dae": {
      const { ColladaLoader } = await import("three/examples/jsm/loaders/ColladaLoader.js");
      const dae = new ColladaLoader(mgr).parse(text(bytes), SIBLING_BASE);
      if (!dae) throw new Error("not a readable COLLADA file");
      return dae.scene;
    }
    case "3ds": {
      const { TDSLoader } = await import("three/examples/jsm/loaders/TDSLoader.js");
      const loader = new TDSLoader(mgr);
      loader.setResourcePath(SIBLING_BASE);
      return loader.parse(bytes, SIBLING_BASE);
    }
    case "usd": {
      const { USDLoader } = await import("three/examples/jsm/loaders/USDLoader.js");
      return new USDLoader(mgr).parse(bytes);
    }
  }
}
