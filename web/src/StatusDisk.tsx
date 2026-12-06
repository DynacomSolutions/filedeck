import { useCallback, useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { BACKGROUND_HEADER, fmtSize } from "./api";
import {
  browserUrl, consumerFolder, consumersOf, filesystemsOf, fmtRate, HISTORY_POINTS, polyline, pushPoint, URL_DISK_STREAM, URL_FILESYSTEMS,
  URL_PRESSURE_EVENTS, URL_SUMMARY, worstLevel, type Consumer, type DiskSnapshot, type Filesystem, type Filesystems, type FsLevel, type Point, type Snapshot,
} from "./diskPressure";
import { checkSignedIn, streamRetryDelay } from "./eventStream";
import { readNdjson } from "./ndjsonStream";
import { CONSUMER_KINDS, viewAddress, type StatusRoute } from "./statusRoute";

const RECONNECT_MS = 3000;
const DEFAULT_TOP = 20;

const levelLabel: Record<FsLevel, string> = { ok: "OK", reserve: "Reserve", critical: "Critical" };
const kindLabel: Record<Consumer["kind"], string> = { cgroup: "Workload", process: "Process", path: "Folder" };

/**
 * Follows an NDJSON stream while the page is visible. The stream closes when the page is hidden or the view unmounts and opens again
 * on return. There is no polling timer: the only timer waits before a reconnect after a failure.
 */
function useStream<T>(url: string | null, onValue: (value: T) => void) {
  const [message, setMessage] = useState("Connecting…");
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
      setMessage("Connecting…");
      let reconnect = true;
      try {
        const r = await fetch(url, { headers: BACKGROUND_HEADER, signal: controller.signal });
        if (!r.ok || !r.body) {
          reconnect = r.status >= 500 || r.status === 429;
          const error = await r.json().catch(() => null) as { error?: string } | null;
          if (current === controller) {
            setMessage(r.status === 404 ? "Disk pressure is off on this node." : "");
            setErrorMessage(r.status === 404 ? "" : error?.error ?? `The stream is unavailable (HTTP ${r.status}).`);
          }
          return;
        }
        if (current !== controller) return;
        setErrorMessage("");
        await readNdjson<T & { type?: string }>(r.body, (value) => {
          if (current !== controller) return;
          if (value.type === "ready") {
            failures = 0;
            setMessage("Live");
          } else handler.current(value);
        });
        if (current === controller) {
          setMessage("Connection ended. Reconnecting…");
          void checkSignedIn();
        }
      } catch {
        if (current === controller) setMessage("Reconnecting…");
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
        setMessage("Paused while the page is hidden.");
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
  const values = points.map(pick);
  const last = values.at(-1);
  return (
    <figure className="disk-graph">
      <figcaption>{label}<strong>{last === undefined ? "–" : format(last)}</strong></figcaption>
      <svg viewBox="0 0 240 48" role="img" aria-label={`${label}, last ${HISTORY_POINTS} samples${last === undefined ? "" : `, now ${format(last)}`}`} preserveAspectRatio="none">
        <line x1="0" y1="47.5" x2="240" y2="47.5" className="disk-graph-axis" />
        <polyline points={polyline(values, 240, 46, max)} className="disk-graph-line" fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
    </figure>
  );
}

function Level({ level }: { level: FsLevel }) {
  return <span className={`disk-level disk-level-${level}`}>{levelLabel[level]}</span>;
}

function Filesystems({ list }: { list: Filesystem[] }) {
  if (list.length === 0) return <p className="status-subtitle">No filesystem level is available. It needs the pressure levels on the node.</p>;
  return (
    <ul className="status-rows" aria-label="Filesystem pressure">
      {list.map((f) => (
        <li className="status-row disk-fs" key={f.path} title={f.restricted ? "You do not have access to this" : undefined}>
          <div>{f.restricted ? <strong>No access</strong> : <code>{f.path}</code>} {f.restricted && <span className="status-subtitle">You do not have access to this </span>}<Level level={f.level} />{f.growthBreach && <span className="disk-level disk-level-critical">Growth breach</span>}</div>
          <dl className="status-facts">
            <div><dt>Free</dt><dd>{fmtSize(f.availBytes)} of {fmtSize(f.sizeBytes)} ({f.freePercent.toFixed(0)}%)</dd></div>
            <div><dt>Lost in 1 hour</dt><dd>{fmtSize(f.loss1h)}</dd></div>
            <div><dt>Lost in 6 hours</dt><dd>{fmtSize(f.loss6h)}</dd></div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function ConsumerTable({ node, consumers }: { node: string; consumers: Consumer[] }) {
  if (consumers.length === 0) return <p className="status-message" role="status">No consumers in this sample.</p>;
  return (
    <div className="disk-table-wrap">
      <table className="disk-table">
        <caption className="sr-only">Top consumers, busiest first</caption>
        <thead><tr><th scope="col">Consumer</th><th scope="col">Kind</th><th scope="col" className="num">Read IOPS</th><th scope="col" className="num">Write IOPS</th><th scope="col" className="num">Read</th><th scope="col" className="num">Write</th><th scope="col" className="num">PSI full</th></tr></thead>
        <tbody>
          {consumers.map((c) => {
            const folder = consumerFolder(c);
            if (c.restricted) {
              // the load of what the account has no access to: one row, with no name, path, process or cgroup
              return (
                <tr key={c.id} className="disk-restricted" title="You do not have access to this">
                  <th scope="row">No access<span className="status-subtitle"> · You do not have access to this</span></th>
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
                <td>{kindLabel[c.kind]}</td>
                {c.kind === "path"
                  ? <td className="num" colSpan={4}>{fmtRate(c.eventsPerSec ?? 0)} events/s</td>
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
        <span className="status-subtitle">{disk.restricted ? "You do not have access to this" : disk.mounts.length ? disk.mounts.join(", ") : "No mount"}</span>
        {own.length > 0 && <Level level={worstLevel(own)} />}
      </div>
      <dl className="status-facts" aria-label={`${disk.name} load`}>
        <div><dt>Utilisation</dt><dd>{(disk.util * 100).toFixed(0)}%</dd></div>
        <div><dt>Read and write IOPS</dt><dd>{fmtRate(disk.rIops)} / {fmtRate(disk.wIops)}</dd></div>
        <div><dt>Read and write throughput</dt><dd>{fmtSize(disk.rBps)}/s / {fmtSize(disk.wBps)}/s</dd></div>
        <div><dt>Queue depth</dt><dd>{disk.queueDepth.toFixed(1)}</dd></div>
        <div><dt>Await, read and write</dt><dd>{disk.rAwaitMs.toFixed(1)} / {disk.wAwaitMs.toFixed(1)} ms</dd></div>
        <div><dt>PSI some, 10 s</dt><dd>{psi.some.avg10.toFixed(1)}%</dd></div>
        <div><dt>PSI full, 10 / 60 / 300 s</dt><dd>{psi.full.avg10.toFixed(1)} / {psi.full.avg60.toFixed(1)} / {psi.full.avg300.toFixed(1)}%</dd></div>
      </dl>
      <div className="disk-graphs">
        <Graph points={points} label="Utilisation" pick={(p) => p.util} format={(n) => `${(n * 100).toFixed(0)}%`} />
        <Graph points={points} label="IO pressure (PSI full, 10 s)" pick={(p) => p.psi} max={100} format={(n) => `${n.toFixed(1)}%`} />
      </div>
      <h4>Filesystems</h4>
      <Filesystems list={own} />
      {!disk.restricted && <>
        <h4>Top consumers</h4>
        <ConsumerTable node={node} consumers={consumers} />
      </>}
    </section>
  );
}

function Summary({ navigate, route }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const { data, error } = useSWR<{ node: string; state: string; disks: { name: string; util: number; psiFull10: number }[] }[]>(URL_SUMMARY, async (url: string) => {
    const r = await fetch(url, { headers: BACKGROUND_HEADER });
    if (!r.ok) throw new Error(`The summary is unavailable (HTTP ${r.status}).`);
    return r.json();
  }, { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false });
  if (error) return <p className="status-message" role="alert">{error.message}</p>;
  if (!data) return <p role="status">Loading nodes…</p>;
  return (
    <>
      <p className="status-message" role="status">Select a node to open its live disk view.</p>
      <ul className="status-rows" aria-label="Nodes">
        {data.map((n) => (
          <li className="status-row" key={n.node}>
            <a data-nav href={viewAddress({ ...route, node: n.node, disk: undefined })} onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
              e.preventDefault();
              navigate({ ...route, node: n.node, disk: undefined });
            }}>{n.node}</a>
            <span className="status-subtitle"> · {n.state === "ok" ? n.disks.map((d) => `${d.name} ${(d.util * 100).toFixed(0)}%`).join(", ") || "No disks" : n.state === "unsupported" ? "Disk pressure is off" : "Unavailable"}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Live({ node, route, navigate }: { node: string; route: StatusRoute; navigate: (route: StatusRoute) => void }) {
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
          ? { text: "Filesystem levels are off on this node.", error: false }
          : { text: `Filesystem levels are unavailable (HTTP ${r.status}).`, error: true });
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
        <p role="status">{message}{snapshot && <> · source {snapshot.source}</>}</p>
        <label>Disk <select value={route.disk ?? ""} onChange={(e) => update({ disk: e.target.value || undefined })}>
          <option value="">All disks</option>
          {route.disk && !snapshot?.disks.some((d) => d.name === route.disk) && <option value={route.disk}>{route.disk}</option>}
          {snapshot?.disks.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
        </select></label>
        <label>Consumers <select value={route.consumer ?? ""} onChange={(e) => update({ consumer: CONSUMER_KINDS.find((k) => k === e.target.value) })}>
          <option value="">All kinds</option>{CONSUMER_KINDS.map((k) => <option key={k} value={k}>{kindLabel[k]}</option>)}
        </select></label>
        <label>Show <select value={top} onChange={(e) => update({ top: +e.target.value === DEFAULT_TOP ? undefined : +e.target.value })}>
          {[5, 10, 20, 50, 100].map((n) => <option key={n} value={n}>Top {n}</option>)}
        </select></label>
      </div>
      {errorMessage && <p className="status-message" role="alert">{errorMessage}</p>}
      {fsMessage && <p className="status-message" role={fsMessage.error ? "alert" : "status"}>{fsMessage.text}</p>}
      {!snapshot && <p className="status-message" role="status">Waiting for the first sample…</p>}
      {missing && <p className="status-message" role="status">The disk {route.disk} is not on this node.</p>}
      {snapshot && disks.map((d) => (
        <Disk key={d.name} node={node} disk={d} snapshot={snapshot} points={history[d.name] ?? []} filesystems={filesystems} route={route} navigate={navigate} />
      ))}
    </>
  );
}

export function StatusDisk({ route, navigate }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  return (
    <div className="status-section">
      <div className="status-section-head"><p>Load of each disk, the filesystem level and the workloads and folders that cause it. The stream is open only while this page is visible.</p></div>
      {route.node ? <Live key={route.node} node={route.node} route={route} navigate={navigate} /> : <Summary route={route} navigate={navigate} />}
    </div>
  );
}
