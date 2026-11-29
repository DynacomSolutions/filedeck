// Which 3D model files the viewer opens, and how. Pure (no DOM, no three.js), so the preview kind can use it without loading the viewer.

/** The browser-side reader (a three.js loader) of a format. */
export type ModelLoaderId = "gltf" | "fbx" | "obj" | "stl" | "ply" | "usd" | "3mf" | "dae" | "3ds";

export type ModelFormat =
  /** read by the viewer itself from the file read route */
  | { how: "direct"; ext: string; loader: ModelLoaderId }
  /** converted to GLB by the server first (`/api/fs/model`); `fallback` is a browser reader to try when the server has no converter */
  | { how: "convert"; ext: string; fallback?: ModelLoaderId };

const DIRECT: Readonly<Record<string, ModelLoaderId>> = {
  glb: "gltf",
  gltf: "gltf",
  fbx: "fbx",
  obj: "obj",
  stl: "stl",
  ply: "ply",
  usdz: "usd",
  "3mf": "3mf",
  dae: "dae",
  "3ds": "3ds",
};

/** The formats the server converts (server/src/model-convert.ts). The USD family has a partial browser reader as a fallback. */
const CONVERT: Readonly<Record<string, ModelLoaderId | undefined>> = { usd: "usd", usda: "usd", usdc: "usd", blend: undefined, uasset: undefined };

/** Lower-case extension without the dot; "" when the name has none (".usd" is a hidden file, not a model). */
const extension = (name: string): string => {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i < 1 ? "" : base.slice(i + 1).toLowerCase();
};

/** How the viewer opens this file name, or null when it is not a model. */
export function modelFormat(name: string): ModelFormat | null {
  const ext = extension(name);
  if (Object.hasOwn(DIRECT, ext)) return { how: "direct", ext, loader: DIRECT[ext]! };
  if (Object.hasOwn(CONVERT, ext)) {
    const fallback = CONVERT[ext];
    return { how: "convert", ext, ...(fallback ? { fallback } : {}) };
  }
  return null;
}

export const isModelName = (name: string): boolean => modelFormat(name) !== null;

/** Every model extension, for lists and tests. */
export const MODEL_EXT: readonly string[] = [...Object.keys(DIRECT), ...Object.keys(CONVERT)];

/**
 * The path a model file asks for (a texture, a material library, a `.bin`), as a virtual path next to the model.
 * `requested` is what the loader would fetch: a relative URL against the model's folder. Returns null for anything that is not a plain relative
 * path (an absolute URL, a `data:` or `blob:` URL, a path that climbs out of the root), so the viewer never fetches from another place.
 */
export function siblingPath(modelPath: string, requested: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(requested) || requested.startsWith("//")) return null;
  let rel = requested.split(/[?#]/)[0] ?? "";
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return null;
  }
  rel = rel.replaceAll("\\", "/");
  const dir = modelPath.slice(0, modelPath.lastIndexOf("/") + 1) || "/";
  const parts = (rel.startsWith("/") ? rel : dir + rel).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(p);
  }
  return out.length ? "/" + out.join("/") : null;
}

/** Where a loader looks for the files that sit next to the model: a made-up base that the URL modifier maps to the read route. */
export const SIBLING_BASE = "fdsib:/";
/** What every URL that is not allowed is fetched as: an empty file, which the loaders report as a missing texture or buffer. */
export const NOTHING = "data:application/octet-stream;base64,";

/**
 * The URL a loader may fetch for the one it asks for. Only these are allowed: a file next to the model (`fdsib:/` plus a relative path,
 * mapped through `siblingPath` to the read route of the same node), a `blob:` or `data:` URL (the loaders make them from bytes they already
 * hold), and the model's own URL. Every other URL (an absolute https:// one, a same-origin /api path, a protocol-relative one, a `file:`
 * one) is given as NOTHING, so a model cannot make the page fetch anything it names.
 */
export function allowedUrl(requested: string, modelUrl: string, modelPath: string, resolve: (virtualPath: string) => string): string {
  if (requested === modelUrl) return requested;
  if (requested.startsWith("blob:") || requested.startsWith("data:")) return requested;
  if (requested.startsWith(SIBLING_BASE)) {
    const p = siblingPath(modelPath, requested.slice(SIBLING_BASE.length));
    return p ? resolve(p) : NOTHING;
  }
  return NOTHING;
}
