import { ViewLede } from "./TechnicalGlossary";
import { Message } from "./Message";
import { useEffect, useRef, useState } from "react";
import { BACKGROUND_HEADER } from "./api";
import { checkSignedIn, streamRetryDelay } from "./eventStream";
import { t as translate, useI18n, type MessageKey } from "./i18n";
import { StatusTime } from "./StatusJobsPanel";
import { NodeStatusCards } from "./NodeHealth";
import { appendChanges, CHANGE_ROW_LIMIT, nextChangeStreamFailureCount, readChanges, type StatusChange } from "./statusChanges";
import { CHANGE_KINDS, changesUrl, type StatusRoute } from "./statusRoute";

const RECONNECT_MS = 3000;
const STREAM_LEASE_MS = 5 * 60_000;
const SAMPLE_MS = 150;
const ANNOUNCE_MS = 4000;

const kindLabelKeys: Record<string, MessageKey> = {
  noaccess: "st.noAccess",
  create: "st.evCreate", delete: "st.evDelete", modify: "st.evModify", close_write: "st.evCloseWrite", attrib: "st.evAttrib", move: "st.evMove",
  ready: "st.evReady", error: "st.evError", reset: "st.evReset", overflow: "st.evOverflow", offline: "st.evOffline", lagged: "st.evLagged",
};

type ChangeRow = StatusChange & { id: number };

function ChangeFeed({ url }: { url: string }) {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);
  const [rows, setRows] = useState<ChangeRow[]>([]);
  const [message, setMessage] = useState(() => translate("st.connecting"));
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
      setMessage(translate("st.connecting"));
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
              setStreamError(error?.error ?? translate("st.changeStreamUnavailable", { status: r.status }));
            }
          }
          return;
        }
        if (current !== controller) return;
        setMessage(translate("st.live"));
        setStreamError("");
        live = true;
        await readChanges(r.body, (event) => {
          if (current !== controller) return;
          if (event.cursor && event.kind !== "lagged") cursor.current = event.cursor;
          if (event.kind === "offline" || event.kind === "error") {
            live = false;
            setMessage(event.kind === "offline" ? translate("st.nodeOfflineWaiting") : "");
            setStreamError(event.kind === "error" ? event.error ?? translate("st.nodeRefusedStream") : "");
          } else if (!live && event.cursor && event.kind !== "lagged") {
            live = true;
            setMessage(translate("st.live"));
            setStreamError("");
          }
          if (event.kind === "ping") return;
          if (live && event.kind !== "lagged") received = true;
          if (pending.current.length === CHANGE_ROW_LIMIT) pending.current.shift();
          pending.current.push({ ...event, id: ++nextId.current });
        });
        if (current === controller) {
          setMessage(translate("st.connEnded"));
          void checkSignedIn();
        }
      } catch (error) {
        readError = error;
        if (current === controller) setMessage(translate("st.reconnecting"));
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
      <div className="sr-only" role="log" aria-label={t("st.newEventsAria")} aria-relevant="additions">
        {announcement.count > 0 && <span key={announcement.batch}>{announcement.count === 1 ? t("st.newEventOne") : t("st.newEventMany", { count: announcement.count })}</span>}
      </div>
      <div className="status-event-toolbar">
        <p role="status">{paused ? t("st.paused") : message}</p>
        <button type="button" onClick={() => setPaused(!paused)}>{paused ? t("st.resume") : t("st.pause")}</button>
        <button type="button" onClick={clear}>{t("st.clear")}</button>
      </div>
      {streamError && !paused && <Message kind="error">{streamError}</Message>}
      <p className="status-subtitle">{t("st.showingRecent", { count: rows.length, max: CHANGE_ROW_LIMIT })}</p>
      {rows.length === 0 && <Message>{t("st.noEventsReceived")}</Message>}
      <ul className="status-rows status-event-list" aria-label={t("st.recentEventsAria")}>
        {rows.filter((event, i, all) => !(event.kind === "noaccess" && all[i + 1]?.kind === "noaccess")).reverse().map((event) => {
          const kindKey = kindLabelKeys[event.kind];
          return (
            <li className="status-row status-event" key={event.id} title={event.kind === "noaccess" ? t("st.noAccessTooltip") : undefined}>
              <div><strong>{kindKey ? t(kindKey) : event.kind}</strong>{event.path && <span className="status-subtitle"> · {event.dir ? t("st.folder") : t("st.file")}</span>}</div>
              {event.time !== undefined && <span className="status-subtitle"><StatusTime at={event.time} /></span>}
              {event.kind === "noaccess" && <div className="status-event-path">{t("st.noAccessTooltip")}</div>}
              <div className="status-event-path">{event.from && <><code>{event.from}</code> → </>}{event.path && <code>{event.path}</code>}{event.reason ?? event.error}</div>
              {!!event.unwatched?.length && <div className="status-event-path">{t("st.unwatchedMounts", { mounts: event.unwatched.join(", ") })}</div>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function StatusEvents({ route, navigate }: { route: StatusRoute; navigate: (route: StatusRoute) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState({ prefix: route.prefix ?? "", glob: route.glob ?? "" });
  const url = route.node ? changesUrl(route.node, route) : null;
  return (
    <div className="status-section">
      <div className="status-section-head"><ViewLede>{t("st.eventsLede")}</ViewLede></div>
      {!url ? <Message>{t("st.selectNodeEvents")}</Message> : <>
        <form className="status-filters" onSubmit={(e) => {
          e.preventDefault();
          navigate({ ...route, prefix: draft.prefix.trim() || undefined, glob: draft.glob.trim() || undefined });
        }}>
          <label>{t("st.pathPrefix")} <input type="text" value={draft.prefix} maxLength={4096} placeholder="/work" onChange={(e) => setDraft({ ...draft, prefix: e.target.value })} /></label>
          <label>{t("st.glob")} <input type="text" value={draft.glob} maxLength={4096} placeholder="*.log" onChange={(e) => setDraft({ ...draft, glob: e.target.value })} /></label>
          <label>{t("st.kindLabel")} <select value={route.kind ?? ""} onChange={(e) => navigate({ ...route, kind: CHANGE_KINDS.find((kind) => kind === e.target.value) })}>
            <option value="">{t("st.allKinds")}</option>{CHANGE_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabelKeys[kind] ? t(kindLabelKeys[kind]) : kind}</option>)}
          </select></label>
          <label>{t("st.entryType")} <select value={route.type ?? ""} onChange={(e) => {
            const value = e.target.value;
            navigate({ ...route, type: value === "file" || value === "dir" ? value : undefined });
          }}><option value="">{t("st.filesAndFolders")}</option><option value="file">{t("st.files")}</option><option value="dir">{t("st.folders")}</option></select></label>
          <button type="submit">{t("st.applyPaths")}</button>
        </form>
        <ChangeFeed key={url} url={url} />
        {/* the watcher and the journal feed this stream: their health is shown here */}
        <NodeStatusCards node={route.node!} sections={["watcher", "journal"]} label={t("st.watcherJournalHealth")} />
      </>}
    </div>
  );
}
