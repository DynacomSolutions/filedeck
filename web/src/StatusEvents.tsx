import { ViewLede } from "./TechnicalGlossary";
import { Message } from "./Message";
import { useEffect, useRef, useState } from "react";
import { BACKGROUND_HEADER } from "./api";
import { checkSignedIn, streamRetryDelay } from "./eventStream";
import { StatusTime } from "./StatusJobsPanel";
import { NodeStatusCards } from "./NodeHealth";
import { appendChanges, CHANGE_ROW_LIMIT, nextChangeStreamFailureCount, readChanges, type StatusChange } from "./statusChanges";
import { CHANGE_KINDS, changesUrl, type StatusRoute } from "./statusRoute";

const RECONNECT_MS = 3000;
const STREAM_LEASE_MS = 5 * 60_000;
const SAMPLE_MS = 150;
const ANNOUNCE_MS = 4000;

const kindLabels: Record<string, string> = {
  noaccess: "No access",
  create: "Create", delete: "Delete", modify: "Modify", close_write: "Close after write", attrib: "Attribute change", move: "Move",
  ready: "Watcher ready", error: "Stream error", reset: "Reset", overflow: "Overflow", offline: "Node offline", lagged: "Stream lagged",
};

type ChangeRow = StatusChange & { id: number };

function ChangeFeed({ url }: { url: string }) {
  const [paused, setPaused] = useState(false);
  const [rows, setRows] = useState<ChangeRow[]>([]);
  const [message, setMessage] = useState("Connecting…");
  const [streamError, setStreamError] = useState("");
  const [announcement, setAnnouncement] = useState({ count: 0, batch: 0 });
  const displayed = useRef<ChangeRow[]>([]);
  const newEvents = useRef(0);
  const cursor = useRef<string | undefined>(undefined);
  const pending = useRef<ChangeRow[]>([]);
  const nextId = useRef(0);

  useEffect(() => {
    if (paused) return;
    let stopped = false;
    let failures = 0;
    let current: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      const batch = pending.current;
      pending.current = [];
      if (!batch.length) return;
      const lastId = displayed.current.at(-1)?.id ?? 0;
      const next = appendChanges(displayed.current, batch);
      newEvents.current += next.filter((event) => event.id > lastId && CHANGE_KINDS.some((kind) => kind === event.kind)).length;
      displayed.current = next;
      setRows(next);
    };
    const announce = () => {
      const count = newEvents.current;
      newEvents.current = 0;
      if (count) setAnnouncement((last) => ({ count, batch: last.batch + 1 }));
    };
    const connect = async () => {
      if (stopped || current || retry !== undefined || document.hidden) return;
      const controller = new AbortController();
      current = controller;
      setMessage("Connecting…");
      const lease = setTimeout(() => controller.abort(), STREAM_LEASE_MS);
      let reconnect = true;
      let live = false;
      let received = false;
      let readError: unknown;
      try {
        const href = new URL(url, location.origin);
        if (cursor.current) href.searchParams.set("since", cursor.current);
        const r = await fetch(href, { headers: BACKGROUND_HEADER, signal: controller.signal });
        if (!r.ok || !r.body || !r.headers.get("content-type")?.startsWith("application/x-ndjson")) {
          reconnect = !r.ok && r.status >= 500;
          if (current === controller) {
            const error = await r.json().catch(() => null) as { error?: string } | null;
            if (current === controller) {
              setMessage("");
              setStreamError(error?.error ?? `Change stream unavailable (HTTP ${r.status}).`);
            }
          }
          return;
        }
        if (current !== controller) return;
        setMessage("Live");
        setStreamError("");
        live = true;
        await readChanges(r.body, (event) => {
          if (current !== controller) return;
          if (event.cursor && event.kind !== "lagged") cursor.current = event.cursor;
          if (event.kind === "offline" || event.kind === "error") {
            live = false;
            setMessage(event.kind === "offline" ? "Node offline. Waiting for its stream…" : "");
            setStreamError(event.kind === "error" ? event.error ?? "The node refused the stream." : "");
          } else if (!live && event.cursor && event.kind !== "lagged") {
            live = true;
            setMessage("Live");
            setStreamError("");
          }
          if (event.kind === "ping") return;
          if (live && event.kind !== "lagged") received = true;
          if (pending.current.length === CHANGE_ROW_LIMIT) pending.current.shift();
          pending.current.push({ ...event, id: ++nextId.current });
        });
        if (current === controller) {
          setMessage("Connection ended. Reconnecting…");
          void checkSignedIn();
        }
      } catch (error) {
        readError = error;
        if (current === controller) setMessage("Reconnecting…");
      } finally {
        clearTimeout(lease);
        if (current === controller) {
          current = undefined;
          if (reconnect && !document.hidden) {
            failures = nextChangeStreamFailureCount(failures, received, readError);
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
      if (document.hidden) disconnect();
      else void connect();
    };
    document.addEventListener("visibilitychange", visible);
    const sample = setInterval(flush, SAMPLE_MS);
    const announcements = setInterval(announce, ANNOUNCE_MS);
    void connect();
    return () => {
      stopped = true;
      disconnect();
      clearInterval(sample);
      clearInterval(announcements);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [url, paused]);

  const clear = () => {
    pending.current = [];
    displayed.current = [];
    newEvents.current = 0;
    setRows([]);
    setAnnouncement((last) => ({ ...last, count: 0 }));
  };

  return (
    <>
      <div className="sr-only" role="log" aria-label="New file and folder events" aria-relevant="additions">
        {announcement.count > 0 && <span key={announcement.batch}>{announcement.count} new {announcement.count === 1 ? "event" : "events"}</span>}
      </div>
      <div className="status-event-toolbar">
        <p role="status">{paused ? "Paused" : message}</p>
        <button type="button" onClick={() => setPaused(!paused)}>{paused ? "Resume" : "Pause"}</button>
        <button type="button" onClick={clear}>Clear</button>
      </div>
      {streamError && !paused && <Message kind="error">{streamError}</Message>}
      <p className="status-subtitle">Showing {rows.length} of up to {CHANGE_ROW_LIMIT} recent events</p>
      {rows.length === 0 && <Message>No events received.</Message>}
      <ul className="status-rows status-event-list" aria-label="Recent change events">
        {rows.filter((event, i, all) => !(event.kind === "noaccess" && all[i + 1]?.kind === "noaccess")).reverse().map((event) => (
          <li className="status-row status-event" key={event.id} title={event.kind === "noaccess" ? "You do not have access to this" : undefined}>
            <div><strong>{kindLabels[event.kind] ?? event.kind}</strong>{event.path && <span className="status-subtitle"> · {event.dir ? "Folder" : "File"}</span>}</div>
            {event.time !== undefined && <span className="status-subtitle"><StatusTime at={event.time} /></span>}
            {event.kind === "noaccess" && <div className="status-event-path">You do not have access to this</div>}
            <div className="status-event-path">{event.from && <><code>{event.from}</code> → </>}{event.path && <code>{event.path}</code>}{event.reason ?? event.error}</div>
            {!!event.unwatched?.length && <div className="status-event-path">Unwatched mounts · {event.unwatched.join(", ")}</div>}
          </li>
        ))}
      </ul>
    </>
  );
}

export function StatusEvents({ route, navigate }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const [draft, setDraft] = useState({ prefix: route.prefix ?? "", glob: route.glob ?? "" });
  const url = route.node ? changesUrl(route.node, route) : null;
  return (
    <div className="status-section">
      <div className="status-section-head"><ViewLede>File and folder changes from one node.</ViewLede></div>
      {!url ? <Message>Select a node to open its event stream.</Message> : <>
        <form className="status-filters" onSubmit={(e) => {
          e.preventDefault();
          navigate({ ...route, prefix: draft.prefix.trim() || undefined, glob: draft.glob.trim() || undefined });
        }}>
          <label>Path prefix <input type="text" value={draft.prefix} maxLength={4096} placeholder="/work" onChange={(e) => setDraft({ ...draft, prefix: e.target.value })} /></label>
          <label>Glob <input type="text" value={draft.glob} maxLength={4096} placeholder="*.log" onChange={(e) => setDraft({ ...draft, glob: e.target.value })} /></label>
          <label>Kind <select value={route.kind ?? ""} onChange={(e) => navigate({ ...route, kind: CHANGE_KINDS.find((kind) => kind === e.target.value) })}>
            <option value="">All kinds</option>{CHANGE_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}
          </select></label>
          <label>Entry type <select value={route.type ?? ""} onChange={(e) => {
            const value = e.target.value;
            navigate({ ...route, type: value === "file" || value === "dir" ? value : undefined });
          }}><option value="">Files and folders</option><option value="file">Files</option><option value="dir">Folders</option></select></label>
          <button type="submit">Apply paths</button>
        </form>
        <ChangeFeed key={url} url={url} />
        {/* the watcher and the journal feed this stream: their health is shown here */}
        <NodeStatusCards node={route.node!} sections={["watcher", "journal"]} label="Watcher and journal health" />
      </>}
    </div>
  );
}
