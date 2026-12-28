import { useCallback, useEffect, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { fileUrl, fmtSize } from "./api";
import { NEEDS_CONVERSION, modelFormat } from "./modelFormats";
import { fmtCount, fmtUnits, type ModelStats } from "./modelStats";
import { Tip } from "./Tooltip";
import { useI18n } from "./i18n";
import "./model.css";

/** A model larger than this waits for a click before it is downloaded and drawn. */
export const MODEL_AUTO_BYTES = 24 * 1024 * 1024;

type Phase = { k: "gate" } | { k: "loading"; fraction: number | null } | { k: "ready"; stats: ModelStats } | { k: "error"; message: string };

/**
 * The 3D viewer panel of the preview pane. three.js and the format readers load only when a model is opened (their own chunks).
 * The model bytes come through the node's file read route, so a file the
 * account may not read never renders, and the same code serves a node or any network source. USD, USDA, USDC, Blender and Unreal files need a server conversion that does not exist yet: the panel says so.
 */
export function ModelView({ node, path, name, size, mtime }: { node: string; path: string; name: string; size: number; mtime: number | null }) {
  const { t } = useI18n();
  const format = modelFormat(name);
  /** where the panel starts for this file: a format that needs server conversion says so and loads nothing; a big file waits for a click */
  const start = (): Phase => (format?.how === "convert" ? { k: "error", message: NEEDS_CONVERSION } : size > MODEL_AUTO_BYTES ? { k: "gate" } : { k: "loading", fraction: null });
  const [phase, setPhase] = useState<Phase>(start);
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
    setPhase(start());
    setWire(false);
    setGrid(true);
  }, [node, path, size, mtime]);

  useEffect(() => {
    if (!go || format?.how !== "direct" || size === 0) return;
    const ctl = new AbortController();
    let made: import("./modelScene").ModelScene | null = null;
    let obs: ResizeObserver | null = null;
    let theme: MutationObserver | null = null;
    setPhase({ k: "loading", fraction: null });
    (async () => {
      const [{ loadModel }, { createScene, disposeObject }] = await Promise.all([import("./modelLoaders"), import("./modelScene")]);
      const el = stage.current;
      // the file was changed or the panel closed while the code loaded: nothing is made
      if (ctl.signal.aborted || !el) return;
      try {
        made = createScene(el);
      } catch {
        throw new Error(t("model.noWebgl"));
      }
      scene.current = made;
      obs = new ResizeObserver(() => made?.resize());
      obs.observe(el);
      theme = new MutationObserver(() => made?.retheme());
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      made.resize();
      const base = { modelPath: path, resolve: (p: string) => fileUrl(node, p), signal: ctl.signal, onProgress: (fraction: number | null) => setPhase({ k: "loading", fraction }) };
      const object = await loadModel({ ...base, loader: format.loader, url: fileUrl(node, path) });
      if (ctl.signal.aborted) {
        disposeObject(object); // loaded after the panel moved on: free what it holds
        return;
      }
      setPhase({ k: "ready", stats: made.show(object) });
    })().catch((e: Error) => {
      if (ctl.signal.aborted || e.name === "AbortError") return;
      setPhase({ k: "error", message: e.message || t("model.loadFailed") });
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
  if (size === 0) return <div className="pv-empty muted">{t("model.emptyFile")}</div>;
  const ready = phase.k === "ready";
  return (
    <div className="mv" ref={root} data-state={phase.k}>
      <div className="mv-bar" role="toolbar" aria-label={t("model.controlsAria")}>
        <Tip label={t("model.wireframeTip")}><button type="button" className={wire ? "on" : ""} aria-pressed={wire} disabled={!ready} onClick={() => setWire(!wire)}><Ic.Box /><span className="mv-lbl">{t("model.wireframe")}</span></button></Tip>
        <Tip label={t("model.gridTip")}><button type="button" className={grid ? "on" : ""} aria-pressed={grid} disabled={!ready} onClick={() => setGrid(!grid)}><Ic.Grid3x3 /><span className="mv-lbl">{t("model.grid")}</span></button></Tip>
        <Tip label={t("model.fitTip")}><button type="button" disabled={!ready} onClick={() => scene.current?.fit()}><Ic.Maximize /><span className="mv-lbl">{t("model.fit")}</span></button></Tip>
        <Tip label={full ? t("model.leaveFullScreen") : t("model.fullScreen")}><button type="button" aria-pressed={full} onClick={toggleFull}>{full ? <Ic.Minimize /> : <Ic.Expand />}<span className="mv-lbl">{full ? t("model.exit") : t("model.fullScreen")}</span></button></Tip>
      </div>
      <div className="mv-stage" ref={stage} tabIndex={0} role="img" aria-label={t("model.stageAria", { name })}>
        {phase.k === "gate" && (
          <div className="mv-card">
            <Ic.Box size={28} aria-hidden="true" />
            <b>{name}</b>
            <span className="muted">{t("model.gateHint", { size: fmtSize(size) })}</span>
            <button type="button" className="mv-go" onClick={() => setGo(true)}><Ic.Eye />{t("model.view3d")}</button>
          </div>
        )}
        {phase.k === "loading" && (
          <div className="mv-card" role="status">
            <Ic.LoaderCircle className="mv-spin" size={22} aria-hidden="true" />
            <span className="muted">{phase.fraction === null ? t("model.loading") : t("model.loadingPct", { pct: Math.round(phase.fraction * 100) })}</span>
          </div>
        )}
        {phase.k === "error" && (
          <div className="mv-card mv-err" role="alert">
            <Ic.TriangleAlert size={22} aria-hidden="true" />
            <b>{t("model.cannotShow")}</b>
            <span>{phase.message}</span>
            <span className="muted">{t("model.downloadHint")}</span>
          </div>
        )}
      </div>
      {ready && (
        <div className="mv-info" role="status">
          <span>{t("model.triangles", { count: fmtCount(phase.stats.triangles) })}</span>
          <span>{t("model.vertices", { count: fmtCount(phase.stats.vertices) })}</span>
          <span>{t(phase.stats.meshes === 1 ? "model.meshOne" : "model.meshMany", { count: phase.stats.meshes })}</span>
          <span title={t("model.boundsTitle", { min: phase.stats.min.map(fmtUnits).join(", "), max: phase.stats.max.map(fmtUnits).join(", ") })}>{t("model.bounds", { size: phase.stats.size.map(fmtUnits).join(" × ") })}</span>
        </div>
      )}
    </div>
  );
}
