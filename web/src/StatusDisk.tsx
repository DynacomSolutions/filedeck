import { ViewLede } from "./TechnicalGlossary";
import { Message } from "./Message";
import { useCallback, useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { BACKGROUND_HEADER, fmtSize } from "./api";
import {
  browserUrl, consumerFolder, consumersOf, filesystemsOf, fmtRate, HISTORY_POINTS, polyline, pushPoint, URL_DISK_STREAM, URL_FILESYSTEMS,
  URL_PRESSURE_EVENTS, URL_SUMMARY, worstLevel, type Consumer, type DiskSnapshot, type Filesystem, type Filesystems, type FsLevel, type Point, type Snapshot,
} from "./diskPressure";
import { checkSignedIn, streamRetryDelay } from "./eventStream";
import { t as translate, useI18n, type MessageKey } from "./i18n";
import { readNdjson } from "./ndjsonStream";
import { CONSUMER_KINDS, viewAddress, type StatusRoute } from "./statusRoute";

const RECONNECT_MS = 3000;
const DEFAULT_TOP = 20;

const levelLabelKey: Record<FsLevel, MessageKey> = { ok: "disk.stateOk", reserve: "disk.stateLowSpace", critical: "disk.stateCritical" };
const kindLabelKey: Record<Consumer["kind"], MessageKey> = { cgroup: "st.kindWorkload", process: "st.kindProcess", path: "st.kindFolder" };

/**
 * Follows an NDJSON stream while the page is visible. The stream closes when the page is hidden or the view unmounts and opens again
 * on return. There is no polling timer: the only timer waits before a reconnect after a failure.
 */
function useStream<T>(url: string | null, onValue: (value: T) => void) {
  const [message, setMessage] = useState(() => translate("st.connecting"));
  const [errorMessage, setErrorMessage] = useState("");
  const handler = useRef(onValue);
  handler.current = onValue;
  useEffect(() => {
    if (!url) return;
    let stopped = false;
    let failures = 0;
    let current: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      if (stopped || current || retry !== undefined || document.hidden) return;
      const controller = new AbortController();
      current = controller;
      setMessage(translate("st.connecting"));
      let reconnect = true;
      try {
        const r = await fetch(url, { headers: BACKGROUND_HEADER, signal: controller.signal });
        if (!r.ok || !r.body) {
          reconnect = r.status >= 500 || r.status === 429;
          const error = await r.json().catch(() => null) as { error?: string } | null;
          if (current === controller) {
            setMessage(r.status === 404 ? translate("st.pressureOff") : "");
            setErrorMessage(r.status === 404 ? "" : error?.error ?? translate("st.streamUnavailable", { status: r.status }));
          }
          return;
        }
        if (current !== controller) return;
        setErrorMessage("");
        await readNdjson<T & { type?: string }>(r.body, (value) => {
          if (current !== controller) return;
          if (value.type === "ready") {
            failures = 0;
            setMessage(translate("st.live"));
          } else handler.current(value);
        });
        if (current === controller) {
          setMessage(translate("st.connEnded"));
          void checkSignedIn();
        }
      } catch {
        if (current === controller) setMessage(translate("st.reconnecting"));
      } finally {
        if (current === controller) {
          current = undefined;
          if (reconnect && !stopped && !document.hidden) {
            failures += 1;
            retry = setTimeout(() => {
              retry = undefined;
              void connect();
            }, streamRetryDelay(RECONNECT_MS, failures));
          }
        }
      }
    };
    const disconnect = () => {
      clearTimeout(retry);
      retry = undefined;
      const controller = current;
      current = undefined;
      controller?.abort();
    };
    const visible = () => {
      if (document.hidden) {
        disconnect();
        setMessage(translate("st.pausedHidden"));
      } else void connect();
    };
    document.addEventListener("visibilitychange", visible);
    void connect();
    return () => {
      stopped = true;
      disconnect();
      document.removeEventListener("visibilitychange", visible);
    };
  }, [url]);
  return { message, errorMessage };
}

function Graph({ points, label, pick, max = 1, format }: { points: Point[]; label: string; pick: (p: Point) => number; max?: number; format: (n: number) => string }) {
  const { t } = useI18n();
  const values = points.map(pick);
  const last = values.at(-1);
  return (
    <figure className="disk-graph">
      <figcaption>{label}<strong>{last === undefined ? "–" : format(last)}</strong></figcaption>
      <svg viewBox="0 0 240 48" role="img" aria-label={t("st.graphAria", { label, count: HISTORY_POINTS, now: last === undefined ? "" : t("st.graphNow", { value: format(last) }) })} preserveAspectRatio="none">
        <line x1="0" y1="47.5" x2="240" y2="47.5" className="disk-graph-axis" />
        <polyline points={polyline(values, 240, 46, max)} className="disk-graph-line" fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
    </figure>
  );
}

function Level({ level }: { level: FsLevel }) {
  const { t } = useI18n();
  return <span className={`disk-level disk-level-${level}`}>{t(levelLabelKey[level])}</span>;
}

function Filesystems({ list }: { list: Filesystem[] }) {
  const { t } = useI18n();
  if (list.length === 0) return <p className="status-subtitle">{t("st.noFsLevel")}</p>;
  return (
    <ul className="status-rows" aria-label={t("st.fsPressureAria")}>
      {list.map((f) => (
        <li className="status-row disk-fs" key={f.path} title={f.restricted ? t("st.noAccessTooltip") : undefined}>
          <div>{f.restricted ? <strong>{t("st.noAccess")}</strong> : <code>{f.path}</code>} {f.restricted && <span className="status-subtitle">{t("st.noAccessTooltip")} </span>}<Level level={f.level} />{f.growthBreach && <span className="disk-level disk-level-critical">{t("st.growthBreach")}</span>}</div>
          <dl className="status-facts">
            <div><dt>{t("disk.free")}</dt><dd>{t("st.freeOf", { avail: fmtSize(f.availBytes), total: fmtSize(f.sizeBytes), pct: f.freePercent.toFixed(0) })}</dd></div>
            <div><dt>{t("st.lost1h")}</dt><dd>{fmtSize(f.loss1h)}</dd></div>
            <div><dt>{t("st.lost6h")}</dt><dd>{fmtSize(f.loss6h)}</dd></div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function ConsumerTable({ node, consumers }: { node: string; consumers: Consumer[] }) {
  const { t } = useI18n();
  if (consumers.length === 0) return <Message>{t("st.noConsumers")}</Message>;
  return (
    <div className="disk-table-wrap">
      <table className="disk-table">
        <caption className="sr-only">{t("st.topConsumersCaption")}</caption>
        <thead><tr><th scope="col">{t("st.colConsumer")}</th><th scope="col">{t("st.colKind")}</th><th scope="col" className="num">{t("st.colReadIops")}</th><th scope="col" className="num">{t("st.colWriteIops")}</th><th scope="col" className="num">{t("st.colRead")}</th><th scope="col" className="num">{t("st.colWrite")}</th><th scope="col" className="num">{t("st.colPsiFull")}</th></tr></thead>
        <tbody>
          {consumers.map((c) => {
            const folder = consumerFolder(c);
            if (c.restricted) {
              // the load of what the account has no access to: one row, with no name, path, process or cgroup
              return (
                <tr key={c.id} className="disk-restricted" title={t("st.noAccessTooltip")}>
                  <th scope="row">{t("st.noAccess")}<span className="status-subtitle"> · {t("st.noAccessTooltip")}</span></th>
                  <td>–</td>
                  <td className="num">{fmtRate(c.rIops)}</td><td className="num">{fmtRate(c.wIops)}</td><td className="num">{fmtSize(c.rBps)}/s</td><td className="num">{fmtSize(c.wBps)}/s</td>
                  <td className="num">–</td>
                </tr>
              );
            }
            return (
              <tr key={c.id}>
                <th scope="row">
                  {folder ? <a data-nav href={browserUrl(node, folder)}><code>{folder}</code></a> : c.link ? <a data-nav href={c.link}>{c.label}</a> : c.label}
                  {c.kind === "process" && c.pid !== undefined && <span className="status-subtitle"> · PID {c.pid}</span>}
                </th>
                <td>{t(kindLabelKey[c.kind])}</td>
                {c.kind === "path"
                  ? <td className="num" colSpan={4}>{t("st.eventsPerSec", { rate: fmtRate(c.eventsPerSec ?? 0) })}</td>
                  : <><td className="num">{fmtRate(c.rIops)}</td><td className="num">{fmtRate(c.wIops)}</td><td className="num">{fmtSize(c.rBps)}/s</td><td className="num">{fmtSize(c.wBps)}/s</td></>}
                <td className="num">{c.psiFull10 === undefined ? "–" : `${c.psiFull10.toFixed(1)}%`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Disk({ node, disk, snapshot, points, filesystems, route, navigate }: {
  node: string; disk: DiskSnapshot; snapshot: Snapshot; points: Point[]; filesystems: Filesystem[]; route: StatusRoute; navigate: (route: StatusRoute) => void;
}) {
  const { t } = useI18n();
  const own = filesystemsOf(disk, filesystems);
  const consumers = consumersOf(disk, route.consumer);
  const { psi } = snapshot;
  return (
    <section className="status-card disk-card" aria-labelledby={`disk-${disk.restricted ? "restricted" : disk.name}`}>
      <div className="status-node-head">
        <h3 id={`disk-${disk.restricted ? "restricted" : disk.name}`}>{route.disk || disk.restricted ? disk.name : <a data-nav href={viewAddress({ ...route, disk: disk.name })} onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          e.preventDefault();
          navigate({ ...route, disk: disk.name });
        }}>{disk.name}</a>}</h3>
        <span className="status-subtitle">{disk.restricted ? t("st.noAccessTooltip") : disk.mounts.length ? disk.mounts.join(", ") : t("st.noMount")}</span>
        {own.length > 0 && <Level level={worstLevel(own)} />}
      </div>
      <dl className="status-facts" aria-label={t("st.diskLoadAria", { name: disk.name })}>
        <div><dt>{t("st.utilisation")}</dt><dd>{(disk.util * 100).toFixed(0)}%</dd></div>
        <div><dt>{t("st.rwIops")}</dt><dd>{fmtRate(disk.rIops)} / {fmtRate(disk.wIops)}</dd></div>
        <div><dt>{t("st.rwThroughput")}</dt><dd>{fmtSize(disk.rBps)}/s / {fmtSize(disk.wBps)}/s</dd></div>
        <div><dt>{t("st.queueDepth")}</dt><dd>{disk.queueDepth.toFixed(1)}</dd></div>
        <div><dt>{t("st.awaitRw")}</dt><dd>{disk.rAwaitMs.toFixed(1)} / {disk.wAwaitMs.toFixed(1)} ms</dd></div>
        <div><dt>{t("st.psiSome10")}</dt><dd>{psi.some.avg10.toFixed(1)}%</dd></div>
        <div><dt>{t("st.psiFull")}</dt><dd>{psi.full.avg10.toFixed(1)} / {psi.full.avg60.toFixed(1)} / {psi.full.avg300.toFixed(1)}%</dd></div>
      </dl>
      <div className="disk-graphs">
        <Graph points={points} label={t("st.utilisation")} pick={(p) => p.util} format={(n) => `${(n * 100).toFixed(0)}%`} />
        <Graph points={points} label={t("st.ioPressure")} pick={(p) => p.psi} max={100} format={(n) => `${n.toFixed(1)}%`} />
      </div>
      <h4>{t("st.filesystems")}</h4>
      <Filesystems list={own} />
      {!disk.restricted && <>
        <h4>{t("st.topConsumers")}</h4>
        <ConsumerTable node={node} consumers={consumers} />
      </>}
    </section>
  );
}

function Summary({ navigate, route }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const { t } = useI18n();
  const { data, error } = useSWR<{ node: string; state: string; disks: { name: string; util: number; psiFull10: number }[] }[]>(URL_SUMMARY, async (url: string) => {
    const r = await fetch(url, { headers: BACKGROUND_HEADER });
    if (!r.ok) throw new Error(translate("st.summaryUnavailable", { status: r.status }));
    return r.json();
  }, { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false });
  if (error) return <Message kind="error">{error.message}</Message>;
  if (!data) return <p role="status">{t("st.loadingNodes")}</p>;
  return (
    <>
      <Message>{t("st.selectNodeDisk")}</Message>
      <ul className="status-rows" aria-label={t("st.nodesAria")}>
        {data.map((n) => (
          <li className="status-row" key={n.node}>
            <a data-nav href={viewAddress({ ...route, node: n.node, disk: undefined })} onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
              e.preventDefault();
              navigate({ ...route, node: n.node, disk: undefined });
            }}>{n.node}</a>
            <span className="status-subtitle"> · {n.state === "ok" ? n.disks.map((d) => `${d.name} ${(d.util * 100).toFixed(0)}%`).join(", ") || t("st.noDisks") : n.state === "unsupported" ? t("st.pressureOffShort") : t("disk.unavailable")}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Live({ node, route, navigate }: { node: string; route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const { t } = useI18n();
  const top = route.top ?? DEFAULT_TOP;
  const [state, setState] = useState<{ snapshot: Snapshot | null; history: Record<string, Point[]> }>({ snapshot: null, history: {} });
  const [filesystems, setFilesystems] = useState<Filesystem[]>([]);
  const [fsMessage, setFsMessage] = useState<{ text: string; error: boolean } | null>(null);
  const onSnapshot = useCallback((snapshot: Snapshot) => {
    if (snapshot.type === "snapshot") setState((s) => ({ snapshot, history: pushPoint(s.history, snapshot) }));
  }, []);
  const { message, errorMessage } = useStream<Snapshot>(URL_DISK_STREAM(node, undefined, top), onSnapshot);

  const loadFilesystems = useCallback(async (signal: AbortSignal) => {
    try {
      const r = await fetch(URL_FILESYSTEMS(node), { headers: BACKGROUND_HEADER, signal });
      if (!r.ok) {
        setFsMessage(r.status === 404
          ? { text: translate("st.fsLevelsOff"), error: false }
          : { text: translate("st.fsLevelsUnavailable", { status: r.status }), error: true });
        return;
      }
      setFsMessage(null);
      setFilesystems(((await r.json()) as Filesystems).filesystems);
    } catch {
      /* aborted or offline: the stream line shows it */
    }
  }, [node]);
  const refresh = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    refresh.current = new AbortController();
    void loadFilesystems(refresh.current.signal);
    return () => refresh.current?.abort();
  }, [loadFilesystems]);
  // a pressure event means that a level changed: read the levels again (no timer)
  useStream<{ kind?: string }>(URL_PRESSURE_EVENTS(node), (event) => {
    if (event.kind === "pressure" && refresh.current) void loadFilesystems(refresh.current.signal);
  });

  const { snapshot, history } = state;
  const disks = snapshot?.disks.filter((d) => !route.disk || d.name === route.disk) ?? [];
  const missing = !!snapshot && !!route.disk && disks.length === 0;
  const update = (next: Partial<StatusRoute>) => navigate({ ...route, ...next });
  return (
    <>
      <div className="status-event-toolbar">
        <p role="status">{message}{snapshot && <> · {t("st.source", { source: snapshot.source })}</>}</p>
        <label>{t("st.diskLabel")} <select value={route.disk ?? ""} onChange={(e) => update({ disk: e.target.value || undefined })}>
          <option value="">{t("st.allDisks")}</option>
          {route.disk && !snapshot?.disks.some((d) => d.name === route.disk) && <option value={route.disk}>{route.disk}</option>}
          {snapshot?.disks.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
        </select></label>
        <label>{t("st.consumersLabel")} <select value={route.consumer ?? ""} onChange={(e) => update({ consumer: CONSUMER_KINDS.find((k) => k === e.target.value) })}>
          <option value="">{t("st.allKinds")}</option>{CONSUMER_KINDS.map((k) => <option key={k} value={k}>{t(kindLabelKey[k])}</option>)}
        </select></label>
        <label>{t("st.showLabel")} <select value={top} onChange={(e) => update({ top: +e.target.value === DEFAULT_TOP ? undefined : +e.target.value })}>
          {[5, 10, 20, 50, 100].map((n) => <option key={n} value={n}>{t("st.topN", { count: n })}</option>)}
        </select></label>
      </div>
      {errorMessage && <Message kind="error">{errorMessage}</Message>}
      {fsMessage && <Message kind={fsMessage.error ? "error" : "status"}>{fsMessage.text}</Message>}
      {!snapshot && <Message>{t("st.waitingFirstSample")}</Message>}
      {missing && <Message>{t("st.diskNotOnNode", { disk: route.disk ?? "" })}</Message>}
      {snapshot && disks.map((d) => (
        <Disk key={d.name} node={node} disk={d} snapshot={snapshot} points={history[d.name] ?? []} filesystems={filesystems} route={route} navigate={navigate} />
      ))}
    </>
  );
}

export function StatusDisk({ route, navigate }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const { t } = useI18n();
  return (
    <div className="status-section">
      <div className="status-section-head"><ViewLede>{t("st.diskLede")}</ViewLede></div>
      {route.node ? <Live key={route.node} node={route.node} route={route} navigate={navigate} /> : <Summary route={route} navigate={navigate} />}
    </div>
  );
}
