import { useCallback, useEffect, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { fileUrl, fmtSize, modelUrl } from "./api";
import { modelFormat } from "./modelFormats";
import { fmtCount, fmtUnits, type ModelStats } from "./modelStats";
import { Tip } from "./Tooltip";
import "./model.css";

/** A model larger than this waits for a click before it is downloaded and drawn. */
export const MODEL_AUTO_BYTES = 24 * 1024 * 1024;

type Phase = { k: "gate" } | { k: "loading"; fraction: number | null } | { k: "ready"; stats: ModelStats; note?: string } | { k: "error"; message: string };

/**
 * The 3D viewer panel of the preview pane. three.js and the format readers load only when a model is opened (their own chunks).
 * The model bytes come through the node's file read route (or the server's GLB conversion for USD, Blender and Unreal files), so a file the
 * account may not read never renders, and the same code serves a node or any network source (an object store supplies a reader, nothing here changes).
 */
export function ModelView({ node, path, name, size, mtime }: { node: string; path: string; name: string; size: number; mtime: number | null }) {
  const format = modelFormat(name);
  const [phase, setPhase] = useState<Phase>(size > MODEL_AUTO_BYTES ? { k: "gate" } : { k: "loading", fraction: null });
  const [wire, setWire] = useState(false);
  const [grid, setGrid] = useState(true);
  const [full, setFull] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const scene = useRef<import("./modelScene").ModelScene | null>(null);
  const [go, setGo] = useState(size <= MODEL_AUTO_BYTES);

  // a different file starts again
  useEffect(() => {
    setGo(size <= MODEL_AUTO_BYTES);
    setPhase(size > MODEL_AUTO_BYTES ? { k: "gate" } : { k: "loading", fraction: null });
    setWire(false);
    setGrid(true);
  }, [node, path, size, mtime]);

  useEffect(() => {
    if (!go || !format || size === 0) return;
    const ctl = new AbortController();
    let made: import("./modelScene").ModelScene | null = null;
    let obs: ResizeObserver | null = null;
    let theme: MutationObserver | null = null;
    setPhase({ k: "loading", fraction: null });
    (async () => {
      const [{ loadModel, ModelHttpError }, { createScene, disposeObject }] = await Promise.all([import("./modelLoaders"), import("./modelScene")]);
      const el = stage.current;
      // the file was changed or the panel closed while the code loaded: nothing is made
      if (ctl.signal.aborted || !el) return;
      try {
        made = createScene(el);
      } catch {
        throw new Error("This browser cannot draw 3D (WebGL is not available).");
      }
      scene.current = made;
      obs = new ResizeObserver(() => made?.resize());
      obs.observe(el);
      theme = new MutationObserver(() => made?.retheme());
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      made.resize();
      const base = { modelPath: path, resolve: (p: string) => fileUrl(node, p), signal: ctl.signal, onProgress: (fraction: number | null) => setPhase({ k: "loading", fraction }) };
      let note: string | undefined;
      let object;
      if (format.how === "direct") {
        object = await loadModel({ ...base, loader: format.loader, url: fileUrl(node, path) });
      } else {
        try {
          object = await loadModel({ ...base, loader: "gltf", url: modelUrl(node, path, mtime) });
        } catch (e) {
          // no converter on the server: the USD family still has a browser reader, which covers part of the format
          if (!(e instanceof ModelHttpError && e.status === 501 && format.fallback)) throw e;
          try {
            object = await loadModel({ ...base, loader: format.fallback, url: fileUrl(node, path) });
            note = `No server converter for .${format.ext}: shown with the browser reader, which supports part of the format.`;
          } catch {
            throw e;
          }
        }
      }
      if (ctl.signal.aborted) {
        disposeObject(object); // loaded after the panel moved on: free what it holds
        return;
      }
      setPhase({ k: "ready", stats: made.show(object), ...(note ? { note } : {}) });
    })().catch((e: Error) => {
      if (ctl.signal.aborted || e.name === "AbortError") return;
      setPhase({ k: "error", message: e.message || "The model could not be loaded." });
    });
    return () => {
      ctl.abort();
      obs?.disconnect();
      theme?.disconnect();
      made?.dispose();
      scene.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go, node, path, mtime, size]);

  useEffect(() => scene.current?.setWireframe(wire), [wire, phase.k]);
  useEffect(() => scene.current?.setGrid(grid), [grid, phase.k]);
  useEffect(() => {
    const f = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.();
  }, []);

  if (!format) return null;
  if (size === 0) return <div className="pv-empty muted">This file is empty.</div>;
  const ready = phase.k === "ready";
  return (
    <div className="mv" ref={root} data-state={phase.k}>
      <div className="mv-bar" role="toolbar" aria-label="3D view controls">
        <Tip label="Show the mesh as wireframe"><button type="button" className={wire ? "on" : ""} aria-pressed={wire} disabled={!ready} onClick={() => setWire(!wire)}><Ic.Box /><span className="mv-lbl">Wireframe</span></button></Tip>
        <Tip label="Show the floor grid"><button type="button" className={grid ? "on" : ""} aria-pressed={grid} disabled={!ready} onClick={() => setGrid(!grid)}><Ic.Grid3x3 /><span className="mv-lbl">Grid</span></button></Tip>
        <Tip label="Fit the model to the view"><button type="button" disabled={!ready} onClick={() => scene.current?.fit()}><Ic.Maximize /><span className="mv-lbl">Fit</span></button></Tip>
        <Tip label={full ? "Leave full screen" : "Full screen"}><button type="button" aria-pressed={full} onClick={toggleFull}>{full ? <Ic.Minimize /> : <Ic.Expand />}<span className="mv-lbl">{full ? "Exit" : "Full screen"}</span></button></Tip>
      </div>
      <div className="mv-stage" ref={stage} tabIndex={0} role="img" aria-label={`3D view of ${name}. Drag to turn, scroll to zoom, hold Shift and drag to move.`}>
        {phase.k === "gate" && (
          <div className="mv-card">
            <Ic.Box size={28} aria-hidden="true" />
            <b>{name}</b>
            <span className="muted">{fmtSize(size)}. The file loads when you ask for it.</span>
            <button type="button" className="mv-go" onClick={() => setGo(true)}><Ic.Eye />View 3D</button>
          </div>
        )}
        {phase.k === "loading" && (
          <div className="mv-card" role="status">
            <Ic.LoaderCircle className="mv-spin" size={22} aria-hidden="true" />
            <span className="muted">{phase.fraction === null ? "Loading the model…" : `Loading the model… ${Math.round(phase.fraction * 100)}%`}</span>
          </div>
        )}
        {phase.k === "error" && (
          <div className="mv-card mv-err" role="alert">
            <Ic.TriangleAlert size={22} aria-hidden="true" />
            <b>The 3D view cannot show this file</b>
            <span>{phase.message}</span>
            <span className="muted">Use Download to open it in another program.</span>
          </div>
        )}
      </div>
      {ready && (
        <div className="mv-info" role="status">
          <span>{fmtCount(phase.stats.triangles)} triangles</span>
          <span>{fmtCount(phase.stats.vertices)} vertices</span>
          <span>{phase.stats.meshes} {phase.stats.meshes === 1 ? "mesh" : "meshes"}</span>
          <span title={`from ${phase.stats.min.map(fmtUnits).join(", ")} to ${phase.stats.max.map(fmtUnits).join(", ")}`}>bounds {phase.stats.size.map(fmtUnits).join(" × ")}</span>
          {phase.note && <span className="muted mv-note">{phase.note}</span>}
        </div>
      )}
    </div>
  );
}
