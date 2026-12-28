import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { SegmentedControl } from "./SegmentedControl";
import useSWR from "swr";
import { ArrowLeft, FolderOpen, HardDrive } from "lucide-react";
import { BACKGROUND_HEADER, fmtDate, fmtSize } from "./api";
import { t as translate, useI18n, type MessageKey } from "./i18n";
import { RADIUS, ringMaximums, nearestRemaining, ringScale, scanningLabel, scanningWord, sliceHasPartialIO, sliceLabel, slicePaint, slicePath, sliceValue, storageModes, storageRefreshMs, storageRings, storageSlices, type Paint, type Slice, type StorageMode, type StorageView } from "./storageSunburst";
import type { Mode } from "./storagePalette";
import type { GroupsResult, IOPressure, Statistics } from "../../server/src/group-types";
import "./storageSunburst.css";

const labelKeys: Record<StorageMode, MessageKey> = { size: "sun.modeSize", read: "sun.modeRead", write: "sun.modeWrite" };
const shortLabelKeys: Record<StorageMode, MessageKey> = { size: "sun.shortSize", read: "sun.shortRead", write: "sun.shortWrite" };
const ringLabelKeys: Record<Slice["level"], MessageKey> = { node: "sun.ringNode", drive: "sun.ringDrive", group: "sun.ringGroup" };
const statLabelKeys = { min: "sun.statMin", mean: "sun.statMean", max: "sun.statMax", resting: "sun.statResting" } as const;

/** the app's theme (the root's data-theme, set by the theme menu): the chart re-colours when it changes */
function useTheme(): Mode {
  return useSyncExternalStore(
    (notify) => {
      const watch = new MutationObserver(notify);
      watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      return () => watch.disconnect();
    },
    () => (document.documentElement.dataset.theme === "light" ? "light" : "dark"),
    () => "dark",
  );
}

function format(n: number, mode: StorageMode) {
  if (mode === "size") return fmtSize(n);
  return n < 1024 ? `${Number(n.toFixed(1))} B/s` : `${fmtSize(n)}/s`;
}

function dataState(slice: Slice, mode: StorageMode, t: typeof translate): string[] {
  const flags = [];
  if (sliceHasPartialIO(slice, mode)) flags.push(t("sun.partialIo"));
  if (slice.group?.unattributed) flags.push(t("sun.unattributed"));
  if (slice.group?.restricted || slice.drive?.restricted) flags.push(t("st.noAccessTooltip"));
  const scanning = scanningLabel(slice.group, fmtSize);
  if (scanning) flags.push(scanning);
  else if (slice.group?.notStored) flags.push(slice.bytes ? t("sun.someNotStored") : t("sun.sizeNotStored"));
  if (slice.group?.stale) flags.push(t("sun.staleSize"));
  if (slice.group?.hardLinks === "heavy") flags.push(t("sun.manyHardLinks"));
  if (slice.group?.errors) flags.push(t("sun.scanErrors", { count: slice.group.errors }));
  return flags;
}

function ioMessage(io: GroupsResult["io"], t: typeof translate) {
  if (io.status === "disabled") return t("sun.ioDisabled");
  if (io.status === "unavailable") return t("sun.ioUnavailable");
  if (io.stale) return t("sun.ioStale");
  return null;
}

async function fetchStorage(url: string): Promise<GroupsResult | null> {
  const response = await fetch(url, { headers: BACKGROUND_HEADER });
  if (response.status === 403) throw new Error(translate("sun.errForbidden"));
  const json = response.headers.get("content-type")?.includes("application/json");
  if (response.status === 404 || (response.ok && !json)) return null;
  if (!response.ok) {
    throw new Error(translate("sun.errHub"));
  }
  const value = await response.json() as GroupsResult;
  if (!Array.isArray(value.nodes) || !Array.isArray(value.unavailable) || !value.io) {
    throw new Error(translate("sun.errHub"));
  }
  return value;
}

const clipText = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}\u2026` : text);

/** The font size that keeps a centre text inside the hole (geometry.ts: `fitCentreText`, simplified): at most `size`, narrower for a long text. */
function fitText(text: string, size: number, width: number, digits = false): number {
  const glyph = digits ? 0.6 : 0.55;
  const fit = (width * 0.9) / Math.max(1, text.length * glyph);
  return Math.max(6, Math.min(size, fit));
}

/** The share of a whole as the dashboard writes it (widgets/sunburst/shared.ts: `percent`). */
const percent = (share: number): string => {
  const p = share * 100;
  if (p > 0 && p < 0.1) return "<0.1%";
  return `${p.toFixed(p >= 10 ? 0 : 1)}%`;
};

/** The mark of a legend row: it matches the arc it names (LegendSwatch.tsx of the dashboard). */
function Swatch({ paint }: { paint: Paint }) {
  return <i aria-hidden="true" className={`storage-swatch storage-swatch-${paint.kind}`}
    style={paint.kind === "fill" ? { background: paint.fill } : paint.kind === "tone" ? { ["--tone" as string]: paint.opacity } : undefined} />;
}

function moveStorageFocus(event: KeyboardEvent<SVGPathElement | HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { currentTarget, key } = event;
  const items = Array.from(currentTarget.closest(".storage-wheel, .storage-key")!
    .querySelectorAll<SVGPathElement | HTMLButtonElement>(".storage-mark, .storage-key button"));
  const index = items.indexOf(currentTarget);
  let next: number;
  switch (key) {
    case "ArrowRight": case "ArrowDown": next = (index + 1) % items.length; break;
    case "ArrowLeft": case "ArrowUp": next = (index + items.length - 1) % items.length; break;
    case "Home": next = 0; break;
    case "End": next = items.length - 1; break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  items[next]?.focus();
}

function StorageTable({ slices, total, mode }: { slices: Slice[]; total: number; mode: StorageMode }) {
  const { t } = useI18n();
  return <table className="storage-data-table">
    <caption>{t("sun.tableCaption")}</caption>
    <thead>
      <tr>
        <th scope="col">{t("acc.colName")}</th>
        <th scope="col">{t("disk.size")}</th>
        <th scope="col">{t("sun.colShare")}</th>
        {mode !== "size" && <th scope="col">{t(labelKeys[mode])}</th>}
      </tr>
    </thead>
    <tbody>
      {slices.map((slice) => {
        const flags = dataState(slice, mode, t);
        const value = sliceValue(slice, mode);
        return <tr key={slice.id}>
          <th scope="row">{slice.description}{flags.length > 0 && <small>{flags.join(" · ")}</small>}</th>
          <td>{fmtSize(slice.bytes)}</td>
          <td>{percent(slice.bytes / total)}</td>
          {mode !== "size" && <td>{value === null ? t("disk.unavailable") : format(value, mode)}</td>}
        </tr>;
      })}
    </tbody>
  </table>;
}

function PressureStats({ pressure }: { pressure: IOPressure }) {
  const { t } = useI18n();
  const stats: { name: string; values: Statistics | null; format: (value: number) => string }[] = [
    { name: t("st.colRead"), values: pressure.read, format: (v) => format(v, "read") },
    { name: t("st.colWrite"), values: pressure.write, format: (v) => format(v, "write") },
    { name: t("st.utilisation"), values: pressure.utilisation, format: (v) => `${Number(v.toFixed(1))}%` },
  ];
  return <dl className="storage-io-stats">{stats.map(({ name, values, format }) =>
    <div key={name}>
      <dt>{name}</dt>
      <dd>{values ? <dl>{(["min", "mean", "max", "resting"] as const).map((key) =>
        <div key={key}><dt>{t(statLabelKeys[key])}</dt><dd>{format(values[key])}</dd></div>
      )}</dl> : t("disk.unavailable")}</dd>
    </div>
  )}</dl>;
}

function SliceDetails({ selection, slices, mode, choose, openFolder }: {
  selection: Slice; slices: Slice[]; mode: StorageMode; choose: (id: string) => void;
  openFolder?: (node: string, path: string) => void;
}) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const jump = (id: string) => {
    choose(id);
    heading.current?.focus();
  };
  const flags = dataState(selection, mode, t);
  const parent = slices.find((s) => s.id === selection.parent);
  const children = slices.filter((slice) => slice.parent === selection.id);
  return <aside className="storage-detail" aria-label={t("sun.selectedSliceAria")}>
    <div className="storage-detail-heading">
      <span className="storage-detail-context">{selection.level === "node" ? t("disk.node") : parent?.description}</span>
      <h3 tabIndex={-1} ref={heading}>{selection.label}</h3>
      <p className="storage-detail-bytes">{selection.group?.notStored && !selection.bytes ? (scanningWord(selection.group) ?? t("sun.sizeNotStored")) : format(selection.bytes, "size")}</p>
    </div>
    {flags.length > 0 && <ul className="storage-flags">
      {flags.map((flag) => <li key={flag}>{flag}</li>)}
    </ul>}
    {(selection.group?.restricted || selection.drive?.restricted) && <p className="storage-no-access">{t("sun.noAccessDetail")}</p>}
    {selection.group?.paths && openFolder && <ul className="storage-folders" aria-label={t("sun.groupFoldersAria")}>
      {selection.group.paths.map((path) => <li key={path}><button type="button" onClick={() => openFolder(selection.node, path)}>
        <FolderOpen size={14} aria-hidden="true" /><span>{t("sun.openBefore")}<code>{path}</code>{t("sun.openAfter")}</span>
      </button></li>)}
    </ul>}
    {selection.group?.scannedAt != null && <p>{t("sun.oldestScan")}<time dateTime={new Date(selection.group.scannedAt).toISOString()}>
      {fmtDate(selection.group.scannedAt)}
    </time></p>}
    {selection.drive && !selection.drive.restricted && <div className="storage-drive-detail">
      {selection.drive.devices.some(({ model }) => model) && <p>{selection.drive.devices.map(({ model }) => model).filter(Boolean).join(" + ")}</p>}
      {selection.drive.mounts.length > 0 && <p>{t("sun.mountedAt", { mounts: selection.drive.mounts.join(", ") })}</p>}
      <p>{selection.drive.usedBytes !== null && selection.drive.capacityBytes !== null
        ? t("sun.usedOfCapacity", { used: fmtSize(selection.drive.usedBytes), capacity: fmtSize(selection.drive.capacityBytes) })
        : t("sun.capacityUnavailable")}</p>
      {selection.drive.overageBytes > 0 && <p className="storage-warning">
        {t("sun.overageWarn", { size: fmtSize(selection.drive.overageBytes) })}
      </p>}
    </div>}
    {selection.io && <PressureStats pressure={selection.io} />}
    {parent && <button type="button" className="storage-parent" onClick={() => jump(parent.id)}><ArrowLeft size={14} aria-hidden="true" />{parent.label}</button>}
    {children.length > 0 && <ul className="storage-slice-list">
      {children.map((slice) => {
        const value = sliceValue(slice, mode);
        const flags = dataState(slice, mode, t);
        return <li key={slice.id}><button type="button" onClick={() => jump(slice.id)}>
          <span>{slice.label}{flags.length > 0 && <small>{flags.join(" · ")}</small>}</span>
          <span>{value === null ? t("disk.unavailable") : slice.group?.notStored && !value && mode === "size" ? (scanningWord(slice.group) ?? t("sun.notStored")) : format(value, mode)}</span>
        </button></li>;
      })}
    </ul>}
  </aside>;
}

export function StorageSunburst({ view, update, openFolder }: {
  view: StorageView;
  update: (patch: Partial<Omit<StorageView, "node">>) => void;
  /** open a folder of a group in a file panel next to this view */
  openFolder?: (node: string, path: string) => void;
}) {
  const { t } = useI18n();
  const { mode, selected, node } = view;
  const theme = useTheme();
  const [showTable, setShowTable] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [chartFocus, setChartFocus] = useState<string | null>(null);
  const [legendFocus, setLegendFocus] = useState<string | null>(null);
  const setSelected = (selected: string) => update({ selected });
  const id = useId();
  const url = node ? `/api/groups?${new URLSearchParams({ node })}` : "/api/groups";
  const { data, error, isLoading } = useSWR<GroupsResult | null, Error>(url, fetchStorage, { refreshInterval: storageRefreshMs, shouldRetryOnError: false });
  const { slices, total } = storageSlices(data?.nodes ?? []);
  const marked = slices.filter((slice) => slice.bytes > 0);
  const visibleFocus = (id: string | null) =>
    marked.find((slice) => slice.id === id)?.id ?? marked.find((slice) => slice.id === selected)?.id ?? marked[0]?.id;
  const chartTabStop = visibleFocus(chartFocus);
  const legendTabStop = visibleFocus(legendFocus);
  const emptyNodes = slices.filter((slice) => slice.level === "node" && !slice.bytes);
  const focus = slices.find((slice) => slice.id === selected) ?? slices.find((s) => s.level === "drive") ?? slices[0];
  const maximums = ringMaximums(marked, mode);
  const current = data && ioMessage(data.io, t);

  const byId = new Map(slices.map((slice) => [slice.id, slice]));
  const shownSlice = (hover ? byId.get(hover) : undefined) ?? (selected ? byId.get(selected) : undefined);
  const S = ringScale;
  const hatchStep = 3.4 * S;
  const centreLabel = shownSlice ? clipText(shownSlice.label, 22) : t("sun.storage");
  const centreValue = format(shownSlice ? shownSlice.bytes : total, "size");
  const centreSub = shownSlice
    ? shownSlice.level === "node" ? t("sun.ofStorage", { pct: percent(total ? shownSlice.bytes / total : 0) }) : `${clipText(shownSlice.node, 10)} · ${percent(total ? shownSlice.bytes / total : 0)}`
    : t("sun.allocated");
  const paintOf = (slice: Slice) => slicePaint(slice, mode, maximums, theme);
  const accessNote = t("st.noAccessTooltip");

  /**
   * Escape in the chart or the legend clears the highlight (hover or keyboard) and the selection, and keeps focus where it is.
   * It is consumed only when it clears something, so a second Escape still closes the drawer or dialog around the view.
   */
  const clearHighlight = (event: KeyboardEvent<SVGPathElement | HTMLButtonElement>) => {
    if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (!hover && !selected) return false;
    event.preventDefault();
    event.stopPropagation();
    setHover(null);
    if (selected) update({ selected: null });
    return true;
  };

  /**
   * Keyboard focus that a refresh would drop to the page body: the focused slice reaches 0 bytes, or the marked list empties
   * while the switch has focus. Remember where focus was, and move it to the nearest slice left, else the plot, else the switch.
   */
  const plot = useRef<HTMLDivElement>(null);
  const tableSwitch = useRef<HTMLButtonElement>(null);
  const lastFocus = useRef<{ region: "chart" | "legend" | "switch"; id?: string; order: string[]; element: Element } | null>(null);
  const markedIds = marked.map((slice) => slice.id);
  const remember = (event: { currentTarget: Element }, region: "chart" | "legend" | "switch", id?: string) => {
    lastFocus.current = { region, id, order: markedIds, element: event.currentTarget };
  };
  const forget = (event: { currentTarget: Element }) => {
    const element = event.currentTarget;
    // focus left on purpose (the element is still there a moment later): nothing to restore. A removed element stays remembered.
    setTimeout(() => { if (element.isConnected && lastFocus.current?.element === element) lastFocus.current = null; }, 0);
  };
  const orderKey = markedIds.join("\n");
  useEffect(() => {
    const last = lastFocus.current;
    const active = document.activeElement;
    if (!last || (active && active !== document.body)) return;
    const root = plot.current?.closest(".storage-sunburst") ?? null;
    if (!root) return;
    const find = (region: string, id: string) => Array.from(root.querySelectorAll<HTMLElement>(
      region === "chart" ? ".storage-wheel [data-slice]" : ".storage-key [data-slice]")).find((element) => element.dataset.slice === id);
    let target: HTMLElement | null | undefined;
    if (last.id && last.region !== "switch") {
      const near = nearestRemaining(last.order, last.id, markedIds);
      target = near ? find(last.region, near) : null;
    }
    target ??= plot.current;
    target ??= tableSwitch.current;
    if (target) {
      target.focus({ preventScroll: true });
      lastFocus.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey, showTable]);

  return <div className="storage-sunburst">
    <div className="storage-controls">
      <SegmentedControl kind="radio" className="storage-toggle" label={t("sun.colourBy")} value={mode}
        onChange={(choice) => update({ mode: choice })}
        options={storageModes.map((choice) => ({
          id: choice,
          label: t(labelKeys[choice]),
          content: <>
            <span className="storage-toggle-long" aria-hidden="true">{t(labelKeys[choice])}</span>
            <span className="storage-toggle-short" aria-hidden="true">{t(shortLabelKeys[choice])}</span>
          </>,
        }))} />
      {marked.length > 0 && <button type="button" className="storage-table-switch" role="switch" aria-checked={showTable} ref={tableSwitch}
        onFocus={(event) => remember(event, "switch")} onBlur={forget} onClick={() => setShowTable(!showTable)}>
        <span aria-hidden="true" />
        {t("sun.showAsTable")}
      </button>}
      {mode !== "size" && current && <p className="storage-warning" role="status">{current}</p>}
    </div>
    {isLoading && <p className="storage-message" role="status">{t("sun.loadingData")}</p>}
    {data === null && <p className="storage-message" role="status">{t("sun.hubNoDataYet")}</p>}
    {error && <p className="storage-message" role="status">{error.message}</p>}
    {!!data?.unavailable.length && <p className="storage-warning" role="status">{t("sun.unavailableNodes", { nodes: data.unavailable.join(", ") })}</p>}
    {data && <div className="storage-layout">
      <div className="storage-plot" ref={plot} tabIndex={-1}>
        {marked.length > 0 ? showTable ? <StorageTable slices={marked} total={total} mode={mode} /> : <>
          <svg className="storage-wheel" viewBox="-200 -200 400 400" role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-desc`}>
            <title id={`${id}-title`}>{t("sun.chartTitle")}</title>
            <desc id={`${id}-desc`}>{t("sun.chartDesc")}</desc>
            <defs>
              {/* the crosshatch of what is not attributed (NodeRing.tsx 37 to 38 and 239 to 240): two sets of thin lines at right angles, turned by 45 degrees */}
              <pattern id={`${id}-hatch`} patternUnits="userSpaceOnUse" width={hatchStep} height={hatchStep} patternTransform="rotate(45)">
                <path d={`M0 0H${hatchStep}M0 0V${hatchStep}`} className="storage-hatch-line" strokeWidth={0.4 * S} fill="none" />
              </pattern>
              {/* the stripes of what the account has no access to: one set of lines, a little heavier */}
              <pattern id={`${id}-stripes`} patternUnits="userSpaceOnUse" width={hatchStep} height={hatchStep} patternTransform="rotate(45)">
                <path d={`M0 0V${hatchStep}`} className="storage-stripe-line" strokeWidth={0.9 * S} fill="none" />
              </pattern>
              <pattern id={`${id}-partial`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <path d="M0 0V7" className="storage-partial-line" />
              </pattern>
              <pattern id={`${id}-stale`} width="6" height="6" patternUnits="userSpaceOnUse">
                <circle cx="3" cy="3" r="1" className="storage-stale-mark" />
              </pattern>
            </defs>
            {marked.map((slice) => {
              const value = sliceValue(slice, mode);
              const paint = paintOf(slice);
              const d = slicePath(slice);
              const label = sliceLabel(slice);
              const flags = dataState(slice, mode, t);
              const name = `${slice.description}, ${fmtSize(slice.bytes)}${mode !== "size" ? `, ${value === null ? t("sun.pressureUnavailable") : format(value, mode)}` : ""}${flags.length ? `, ${flags.join(", ")}` : ""}`;
              const empty = paint.kind === "hatch" || paint.kind === "stripes";
              return <g key={slice.id}>
                <path d={d} data-slice={slice.id} className={`storage-mark storage-mark-${paint.kind}`} role="button" tabIndex={chartTabStop === slice.id ? 0 : -1}
                  {...(paint.kind === "fill" ? { fill: paint.fill } : paint.kind === "tone" ? {} : { fill: `url(#${id}-${paint.kind})` })}
                  style={paint.kind === "tone" ? { fillOpacity: paint.opacity } : undefined}
                  strokeWidth={empty ? 0.4 * S : 0.75 * S}
                  aria-label={name} aria-pressed={selected === slice.id} data-highlighted={shownSlice?.id === slice.id || undefined}
                  onClick={() => { setChartFocus(slice.id); setSelected(slice.id); }}
                  onMouseEnter={() => setHover(slice.id)} onMouseLeave={() => setHover(null)}
                  onFocus={(event) => { setChartFocus(slice.id); setHover(slice.id); remember(event, "chart", slice.id); }} onBlur={(event) => { setHover(null); forget(event); }}
                  onKeyDown={(event) => {
                    if (clearHighlight(event)) return;
                    moveStorageFocus(event);
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      setSelected(slice.id);
                    }
                  }}><title>{slice.group?.restricted || slice.drive?.restricted ? `${name}. ${accessNote}` : name}</title></path>
                {sliceHasPartialIO(slice, mode) && <path d={d} fill={`url(#${id}-partial)`} className="storage-overlay" />}
                {(slice.group?.stale || slice.group?.notStored) && <path d={d} fill={`url(#${id}-stale)`} className="storage-overlay" />}
                {label && <text aria-hidden="true" className="storage-mark-label" x={label.x} y={label.y} fontSize={label.size}
                  transform={`rotate(${label.angle} ${label.x} ${label.y})`}>{label.text}</text>}
              </g>;
            })}
            <g className="storage-centre" aria-hidden="true">
              <text className="storage-centre-label" y={-14 * S} fontSize={fitText(centreLabel, 9.5 * S, RADIUS)}>{centreLabel}</text>
              <text className="storage-centre-value" y={8 * S} fontSize={fitText(centreValue, 22 * S, RADIUS, true)}>{centreValue}</text>
              <text className="storage-centre-sub" y={22 * S} fontSize={fitText(centreSub, 8 * S, RADIUS)}>{centreSub}</text>
            </g>
          </svg>
          <div className="storage-legend">
            <ul className="storage-key" aria-label={t("sun.legendAria")} tabIndex={-1}>
              {marked.map((slice) => {
                const paint = paintOf(slice);
                const restricted = slice.group?.restricted || slice.drive?.restricted;
                return <li key={slice.id} className={`storage-key-${slice.level}`}>
                  <button type="button" tabIndex={legendTabStop === slice.id ? 0 : -1} data-slice={slice.id}
                    aria-pressed={selected === slice.id} data-highlighted={shownSlice?.id === slice.id || undefined}
                    onClick={() => setSelected(slice.id)} onMouseEnter={() => setHover(slice.id)} onMouseLeave={() => setHover(null)}
                    onFocus={(event) => { setLegendFocus(slice.id); setHover(slice.id); remember(event, "legend", slice.id); }} onBlur={(event) => { setHover(null); forget(event); }}
                    onKeyDown={(event) => { if (!clearHighlight(event)) moveStorageFocus(event); }} title={restricted ? accessNote : slice.description}>
                    <Swatch paint={paint} />
                    <span className="storage-key-label">{slice.label}</span>
                    <span className="storage-key-value">{fmtSize(slice.bytes)}</span>
                    <span className="storage-key-share">{percent(total ? slice.bytes / total : 0)}</span>
                  </button>
                </li>;
              })}
            </ul>
            {mode !== "size" && <ul className="storage-ring-scale">
              {(Object.keys(storageRings) as Slice["level"][]).map((ring) => {
                const max = maximums[ring];
                return <li key={ring}><span>{t(ringLabelKeys[ring])}</span> {max === null ? t("disk.unavailable") : t("sun.ringRange", { min: format(0, mode), max: format(max, mode) })}</li>;
              })}
            </ul>}
            {mode !== "size" && marked.some((slice) => sliceHasPartialIO(slice, mode)) &&
              <div><i className="storage-swatch-partial" aria-hidden="true" />{t("sun.partialIo")}</div>}
            <div><i className="storage-swatch-stale" aria-hidden="true" />{t("sun.staleOrIncomplete")}</div>
          </div>
        </> : <div className="storage-empty" role="status">
          <HardDrive size={28} aria-hidden="true" />
          <h3>{focus ? t("sun.noAllocatedTitle") : data.nodes.length === 0 && !data.unavailable.length ? t("sun.noViewableTitle") : t("sun.noDataTitle")}</h3>
          <p>{focus ? t("sun.noAllocatedBody") : data.nodes.length === 0 && !data.unavailable.length
            ? t("sun.noViewableBody")
            : t("sun.noDataBody")}</p>
        </div>}
      </div>
      {focus && <SliceDetails selection={focus} slices={slices} mode={mode} choose={setSelected} openFolder={openFolder} />}
      {emptyNodes.length > 0 && slices.filter((slice) => slice.level === "node").length > 1 && <ul className="storage-slice-list" aria-label={t("sun.emptyNodesAria")}>
        {emptyNodes.map((slice) => <li key={slice.id}><button type="button" onClick={() => setSelected(slice.id)}>{slice.label}</button></li>)}
      </ul>}
    </div>}
    {mode === "size" && current && <p className="storage-message" role="status">{current}</p>}
  </div>;
}
