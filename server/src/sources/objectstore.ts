import { PassThrough, Readable } from "node:stream";
import { GetObjectCommand, HeadObjectCommand, ListBucketsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { FsError, MAX_LIST } from "../fsops.ts";
import { cleanVirtual } from "../paths.ts";
import { s3Error } from "./s3.ts";
import type { Credentials, SourceBackend, SourceConfig, SourceEntry, SourceStat } from "./types.ts";

/** The longest a store may take to answer one call before it counts as down. */
const CONNECT_TIMEOUT_MS = 10_000;
/** A socket that says nothing for this long is dead (an idle timeout, not a limit on the whole call: a long download keeps sending). */
const IDLE_TIMEOUT_MS = 30_000;
/** The longest a `Retry-After` of the store is honoured. */
const RETRY_AFTER_CAP_MS = 30_000;
/** Attempts for the cheap checks (the online dot, the policy probe): a busy store is asked once more, not six times. */
const CHECK_ATTEMPTS = 2;
/**
 * The longest one call that is not a download may take, from the request to the end of its answer. The SDK drops its socket timer when the
 * headers arrive, so an answer whose body stalls (a listing, the bucket list) would hold the call, and the shared bucket request, for ever.
 */
const CALL_DEADLINE_MS = 120_000;
/** The most pages one listing follows: a store that cuts every page to a row could otherwise keep a listing busy for ever. */
const MAX_PAGES = Math.floor(MAX_LIST / 100) + 10;
/** A plain bucket that has the name of a tenant is listed under this suffix, so the tenant keeps its name. */
export const PLAIN_SUFFIX = " (bucket)";
/** The standard S3 limit of one ListObjectsV2 page; a store may cut a page sooner, so the listing always follows the token. */
const PAGE_KEYS = 1000;
/** How long the files of the Secret are kept before they are read again (a rotated Secret is picked up within this time). */
const CREDENTIALS_TTL_MS = 30_000;
/** How long the bucket list is kept before a path is resolved against a fresh one. */
const BUCKETS_TTL_MS = 20_000;
/** How long a tenant stays "hidden by policy" (or open) before it is asked again. */
const POLICY_TTL_MS = 5 * 60_000;
const OPEN_TTL_MS = 60_000;
/** Tenants asked about at one time when a folder of tenants or buckets is listed. */
const POLICY_PROBES = 6;
/** ETags kept from HEAD for the read that follows, and for how long. */
const ETAG_KEEP = 500;
const ETAG_TTL_MS = 60_000;

export interface ObjectStoreOptions {
  /** the signing region; "auto" for HoardDB. The Secret key `region` wins. */
  region?: string;
}

/** How a call is repeated when the store answers 503 SlowDown (or a connection drops). Tests make the delays small. */
export interface RetryPolicy {
  attempts: number;
  baseMs: number;
  maxMs: number;
  /** replaceable so tests need no real waiting */
  sleep?: (ms: number) => Promise<void>;
}
const DEFAULT_RETRY: RetryPolicy = { attempts: 6, baseMs: 250, maxMs: 8_000 };

/** Source types that never change anything (the hub refuses every change for them, for administrators too). */
export const OBJECT_STORE_TYPES: ReadonlySet<string> = new Set(["objectstore"]);
export const OBJECT_STORE_READ_ONLY = "object stores are read only";
const READ_ONLY = OBJECT_STORE_READ_ONLY;

/** What the store says for a bucket of a tenant in its `read_all_exclude_tenants` list (403 AccessDenied). Not a credential error. */
export const POLICY_TEXT = "hidden by policy (read_all_exclude_tenants)";
const policyError = () => new FsError(403, POLICY_TEXT, { reason: "policy" });
export const isPolicyError = (e: unknown): boolean => e instanceof FsError && e.extra?.reason === "policy";
/** The 403 of that policy: AccessDenied with the policy's own words. Any other 403 stays a plain permission error. */
const isPolicy = (e: unknown) => (e as SdkError).name === "AccessDenied" && /read_all_exclude_tenants|hidden by policy/i.test((e as { message?: string }).message ?? "");

/** A bucket name `<tenant>.<bucket>` with a single dot splits in two; any other name is a bucket of its own, without a tenant. */
export function splitBucket(name: string): { tenant: string; bucket: string } | null {
  const i = name.indexOf(".");
  return i > 0 && i === name.lastIndexOf(".") && i < name.length - 1 ? { tenant: name.slice(0, i), bucket: name.slice(i + 1) } : null;
}

/** The tenants of a bucket list: the part before the dot of every `<tenant>.<bucket>` name. */
const tenantsOf = (names: Map<string, unknown>): Set<string> => {
  const t = new Set<string>();
  for (const n of names.keys()) {
    const sp = splitBucket(n);
    if (sp) t.add(sp.tenant);
  }
  return t;
};

type Where = { kind: "root" } | { kind: "tenant"; tenant: string } | { kind: "bucket"; bucket: string; key: string; tenant?: string };

type SdkError = { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };

/** 503 SlowDown and its kin: the store asks the client to slow down and try again. */
export function isSlowDown(e: unknown): boolean {
  const err = e as SdkError;
  const status = err.$metadata?.httpStatusCode;
  return err.name === "SlowDown" || err.name === "ServiceUnavailable" || err.name === "Throttling" || err.name === "ThrottlingException" || err.name === "RequestLimitExceeded" || status === 503 || status === 429;
}
/** The wait a `Retry-After` header asks for (seconds or an HTTP date), in ms; 0 when there is none. */
export function retryAfterMs(e: unknown, now = Date.now()): number {
  const h = (e as { $response?: { headers?: Record<string, string> } }).$response?.headers;
  const v = h?.["retry-after"] ?? h?.["Retry-After"];
  if (!v) return 0;
  const secs = Number(v);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, RETRY_AFTER_CAP_MS) : 0;
}
const isTransient = (e: unknown) => {
  const c = (e as SdkError).code;
  return c === "ECONNRESET" || c === "EPIPE" || c === "ETIMEDOUT" || c === "ECONNABORTED" || (e as SdkError).name === "TimeoutError";
};

/** Map an SDK error to an FsError without echoing server text, keys or endpoints (never the credentials). */
export function storeError(e: unknown, what: string): FsError {
  if (e instanceof FsError) return e;
  const err = e as SdkError;
  const status = err.$metadata?.httpStatusCode;
  if (err.name === "AbortError" || err.name === "CanceledError") return new FsError(400, "canceled");
  if (isPolicy(e)) return policyError();
  if (isSlowDown(e)) return new FsError(503, "the object store is busy, try again soon");
  switch (err.name) {
    case "PreconditionFailed":
      return new FsError(409, "the object changed while it was read, open it again");
    case "InvalidRange":
      return new FsError(416, "range not satisfiable");
    case "RequestTimeTooSkewed":
      return new FsError(502, "the clock differs too much from the object store");
    case "NoSuchBucket":
      return new FsError(404, "bucket not found");
    case "AuthorizationHeaderMalformed":
    case "InvalidToken":
    case "ExpiredToken":
      return new FsError(502, "authentication failed");
  }
  if (status === 416) return new FsError(416, "range not satisfiable");
  if (status === 412) return new FsError(409, "the object changed while it was read, open it again");
  return s3Error(e, what);
}

/**
 * Keys come back URL-encoded (`encoding-type=url`) so that control characters survive the XML 1.0 answer, and the SDK does not
 * decode them. S3 writes a space as `+` and a plus as `%2B` (form encoding). A store that writes a space as `%20` may leave a plus as it
 * is. So `+` is a space only while the page shows no `%20`: one `%20` anywhere in the page says it is percent encoding, where a `+` is a plus.
 * A bad escape leaves the text as it is. (Which style HoardDB uses still has to be checked against a live store.)
 */
const decodeKey = (k: string | undefined, encoded: boolean, plusIsSpace: boolean): string => {
  if (!k || !encoded) return k ?? "";
  try {
    return decodeURIComponent(plusIsSpace ? k.replace(/\+/g, " ") : k);
  } catch {
    return k;
  }
};
const plusIsSpaceIn = (keys: (string | undefined)[]) => !keys.some((k) => k?.includes("%20"));

/**
 * An idle watchdog for a response body. The SDK's socket timeout stops at the headers (and is armed late for values from 6 s), so a body
 * that stalls half way would hang a download. The timer restarts on each chunk and is off while the consumer holds the stream back
 * (backpressure), so a slow client never kills a live download; a store that goes silent does.
 */
export function withIdleWatchdog(body: Readable, ms: number): Readable {
  const out = new PassThrough();
  let timer: NodeJS.Timeout | undefined;
  const stop = () => clearTimeout(timer);
  const arm = () => {
    stop();
    if (!body.isPaused() && !body.destroyed && !body.readableEnded) timer = setTimeout(() => body.destroy(Object.assign(new Error("the object store stopped sending"), { name: "TimeoutError", code: "ETIMEDOUT" })), ms);
  };
  body.on("data", arm);
  body.on("resume", arm);
  body.on("pause", stop);
  body.on("end", stop);
  // the connection closed before the body ended (a reset, a cut): the consumer must see an error, not a short object
  body.on("close", () => {
    stop();
    if (!body.readableEnded && !out.destroyed) out.destroy(Object.assign(new Error("the object store closed the connection before the end"), { code: "ECONNRESET" }));
  });
  body.on("error", (e) => (stop(), out.destroy(e)));
  out.on("close", () => (stop(), body.destroy()));
  body.pipe(out);
  arm();
  return out;
}

/**
 * A read-only view of one S3-compatible object store with many buckets (HoardDB, MinIO, Ceph, AWS). The virtual path is
 * `/<bucket>/<key...>`: the buckets are the folders of `/`, key prefixes are folders below them. Standard S3 calls only:
 * ListBuckets, ListObjectsV2 (prefix, `/` delimiter, continuation token), HeadObject and GetObject with a Range. Path-style
 * addressing is forced, so any bucket name works (`tenant.bucket`, `a_b`, up to 127 characters), as it is never used as a host name.
 * Folders have no size or time of their own; a size shown for one is the sum of a complete listing and nothing else.
 * Credentials: Secret files `accessKeyId`, `secretAccessKey`, optional `token`, `region` and `endpoint` (the endpoint
 * of the Secret wins over `host`, so a store moves with its keys).
 */
export class ObjectStoreBackend implements SourceBackend {
  readonly type = "objectstore";
  private readonly client: S3Client;
  private readonly retry: RetryPolicy;
  private readonly bodyIdleMs: number;
  private readonly deadlineMs: number;

  constructor(cfg: SourceConfig, creds: () => Promise<Credentials>, retry?: Partial<RetryPolicy> & { idleMs?: number; bodyIdleMs?: number; deadlineMs?: number }) {
    const o = (cfg.options ?? {}) as ObjectStoreOptions;
    this.retry = { ...DEFAULT_RETRY, ...retry };
    this.bodyIdleMs = retry?.bodyIdleMs ?? retry?.idleMs ?? IDLE_TIMEOUT_MS;
    this.deadlineMs = retry?.deadlineMs ?? CALL_DEADLINE_MS;
    // the endpoint, the region and the keys each ask for the Secret on every call: read its files once in a while, not ten times a call
    const raw = creds;
    let held: { at: number; value: Promise<Credentials> } | undefined;
    creds = () => {
      if (!held || Date.now() - held.at > CREDENTIALS_TTL_MS) {
        const value = raw();
        held = { at: Date.now(), value };
        value.catch(() => {
          if (held?.value === value) held = undefined;
        });
      }
      return held.value;
    };
    const fallback = cfg.host.includes("://") ? cfg.host : `https://${cfg.host}`;
    this.client = new S3Client({
      endpoint: async () => {
        const u = new URL((await creds()).endpoint || fallback);
        return { protocol: u.protocol, hostname: u.hostname, ...(u.port ? { port: Number(u.port) } : {}), path: u.pathname.replace(/\/+$/, "") || "/" };
      },
      region: async () => (await creds()).region || o.region || "auto",
      forcePathStyle: true,
      // Only compute checksums when an operation needs them: custom servers often reject the SDK's default trailers.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      // The retry below owns SlowDown; one layer only, so a busy store is not asked 3 x 6 times.
      maxAttempts: 1,
      // socketTimeout is the idle timeout (no bytes for that long); requestTimeout would only warn in this SDK and caps the whole call
      requestHandler: { socketTimeout: retry?.idleMs ?? IDLE_TIMEOUT_MS, connectionTimeout: CONNECT_TIMEOUT_MS } as never,
      credentials: async () => {
        const c = await creds();
        if (!c.accessKeyId || !c.secretAccessKey) throw Object.assign(new Error("missing"), { name: "CredentialsProviderError" });
        // an expiry makes the SDK ask again, so a rotated Secret is picked up without a restart
        return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.token ? { sessionToken: c.token } : {}), expiration: new Date(Date.now() + 10 * 60_000) };
      },
    });
  }

  /**
   * One call with SlowDown retries (exponential backoff with jitter, a `Retry-After` of the store is honoured) and a mapped error.
   * `attempts` lowers the tries for cheap checks; `signal` stops the call and its retries when the client has gone. Every attempt that
   * is not a download (`deadline: false`) also has a deadline for the whole answer, body included: past it the call fails with 504.
   */
  private async call<T>(fn: (abortSignal?: AbortSignal) => Promise<T>, what: string, o: { attempts?: number; signal?: AbortSignal; deadline?: boolean } = {}): Promise<T> {
    const { baseMs, maxMs } = this.retry;
    const attempts = Math.min(this.retry.attempts, o.attempts ?? this.retry.attempts);
    const sleep = this.retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let n = 1; ; n++) {
      if (o.signal?.aborted) throw new FsError(400, "canceled");
      const late = o.deadline === false ? undefined : AbortSignal.timeout(this.deadlineMs);
      const signals = [o.signal, late].filter((x): x is AbortSignal => !!x);
      try {
        return await fn(signals.length > 1 ? AbortSignal.any(signals) : signals[0]);
      } catch (e) {
        // the deadline ended it (and the client is still there): a plain timeout, not a retry
        if (late?.aborted && !o.signal?.aborted) throw new FsError(504, "the object store did not answer in time");
        if (n < attempts && !o.signal?.aborted && (isSlowDown(e) || isTransient(e))) {
          await sleep(Math.max(Math.min(maxMs, baseMs * 2 ** (n - 1)) * (0.5 + Math.random() / 2), retryAfterMs(e)));
          continue;
        }
        throw storeError(e, what);
      }
    }
  }

  /**
   * `ListBuckets` as a map name -> creation time, kept for a short while: every path below `/` is resolved against it. One request is in
   * flight at a time, whoever asks. A repeated continuation token is an error; the list stops after MAX_LIST + 1 names and says it is cut.
   */
  private bucketCache?: { at: number; names: Map<string, number | null>; truncated: boolean };
  private bucketFlight?: { promise: Promise<{ names: Map<string, number | null>; truncated: boolean }>; waiters: number; ctl: AbortController };
  private async bucketMap(force = false, signal?: AbortSignal): Promise<Map<string, number | null>> {
    return (await this.bucketList(force, signal)).names;
  }
  /**
   * The shared request belongs to nobody: it runs under its own AbortController, which aborts only when every caller waiting for it has
   * gone. Each caller races its own signal against the shared promise, so one caller that leaves never fails the others.
   */
  private bucketList(force: boolean, signal?: AbortSignal): Promise<{ names: Map<string, number | null>; truncated: boolean }> {
    const c = this.bucketCache;
    if (c && Date.now() - c.at < (force ? 2_000 : BUCKETS_TTL_MS)) return Promise.resolve(c);
    let f = this.bucketFlight;
    if (!f || f.ctl.signal.aborted) {
      const ctl = new AbortController();
      const flight = { promise: this.fetchBuckets(ctl.signal), waiters: 0, ctl };
      this.bucketFlight = f = flight;
      const done = () => {
        if (this.bucketFlight === flight) this.bucketFlight = undefined;
      };
      flight.promise.then(done, done);
    }
    const flight = f;
    flight.waiters++;
    return new Promise((resolve, reject) => {
      let left = false;
      const leave = () => {
        if (left) return false;
        left = true;
        flight.waiters--;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        reject(new FsError(400, "canceled"));
        if (flight.waiters === 0) flight.ctl.abort();
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        (v) => leave() && resolve(v),
        (e) => leave() && reject(e),
      );
    });
  }
  private async fetchBuckets(signal: AbortSignal): Promise<{ names: Map<string, number | null>; truncated: boolean }> {
    const names = new Map<string, number | null>();
    const seen = new Set<string>();
    let truncated = false;
    let token: string | undefined;
    for (let pages = 1; ; pages++) {
      const r = await this.call((abortSignal) => this.client.send(new ListBucketsCommand({ ...(token ? { ContinuationToken: token } : {}) }), { abortSignal }), "listing", { signal });
      for (const b of r.Buckets ?? []) if (b.Name) names.set(b.Name, b.CreationDate?.getTime() ?? null);
      token = r.ContinuationToken || undefined;
      if (!token) break;
      if (seen.has(token)) throw new FsError(502, "the object store repeated a continuation token");
      seen.add(token);
      // too many names, or too many pages for them: the list is cut here, and says so
      if (names.size > MAX_LIST || pages >= MAX_PAGES) {
        truncated = true;
        break;
      }
    }
    const held = { at: Date.now(), names, truncated };
    this.bucketCache = held;
    return held;
  }

  /**
   * Where a virtual path points. The store names its buckets `<tenant>.<bucket>`, and the tree groups them by tenant:
   * `/` holds the tenants (and buckets whose name does not split at a single dot), `/<tenant>` the buckets, `/<tenant>/<bucket>/<key>` the objects.
   */
  private async where(p: string, signal?: AbortSignal, again = true): Promise<Where | null> {
    const parts = cleanVirtual(p);
    if (parts.length === 0) return { kind: "root" };
    const names = await this.bucketMap(!again, signal);
    const a = parts[0]!;
    const tenants = tenantsOf(names);
    // a plain bucket that has the name of a tenant is listed (and addressed) as "<name> (bucket)"; the tenant keeps its own name
    if (a.endsWith(PLAIN_SUFFIX)) {
      const plain = a.slice(0, -PLAIN_SUFFIX.length);
      if (tenants.has(plain) && names.has(plain) && !splitBucket(plain)) return { kind: "bucket", bucket: plain, key: parts.slice(1).join("/") };
    }
    if (tenants.has(a)) {
      if (parts.length === 1) return { kind: "tenant", tenant: a };
      const name = `${a}.${parts[1]}`;
      if (names.has(name) && splitBucket(name)) return { kind: "bucket", bucket: name, key: parts.slice(2).join("/"), tenant: a };
    } else if (names.has(a) && !splitBucket(a)) return { kind: "bucket", bucket: a, key: parts.slice(1).join("/") };
    // a bucket made a moment ago: look once more at a fresh list
    return again ? this.where(p, signal, false) : null;
  }

  /** the key prefix of the folder `key`: "" for a bucket's top, "a/b/" otherwise */
  private prefixOf = (key: string) => (key === "" ? "" : key.replace(/\/*$/, "/"));

  /** Tenants whose buckets the store hides by policy (read_all_exclude_tenants): learned from the 403 on a request, kept for a while. */
  private locked = new Map<string, { at: number; hidden: boolean }>();
  private isLocked = (tenant: string | undefined) => {
    const l = tenant ? this.locked.get(tenant) : undefined;
    return !!l && l.hidden && Date.now() - l.at < POLICY_TTL_MS;
  };
  private note(tenant: string | undefined, hidden: boolean) {
    if (tenant) this.locked.set(tenant, { at: Date.now(), hidden });
  }
  /** One one-key listing of a bucket: the policy 403 is a normal answer here (the bucket is hidden, the source is not down). */
  private async probe(bucket: string, signal?: AbortSignal): Promise<boolean> {
    const tenant = splitBucket(bucket)?.tenant;
    const known = tenant ? this.locked.get(tenant) : undefined;
    if (known && Date.now() - known.at < (known.hidden ? POLICY_TTL_MS : OPEN_TTL_MS)) return known.hidden;
    try {
      await this.call((abortSignal) => this.client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1, EncodingType: "url" }), { abortSignal }), "probe", { attempts: CHECK_ATTEMPTS, signal });
      this.note(tenant, false);
      return false;
    } catch (e) {
      if (isPolicyError(e)) return this.note(tenant, true), true;
      return false; // any other answer says nothing about the policy
    }
  }
  /** Fails with the policy error when the bucket's tenant is hidden; otherwise returns. */
  private async open(bucket: string) {
    const tenant = splitBucket(bucket)?.tenant;
    if (this.isLocked(tenant)) throw policyError();
  }
  private async seen<T>(bucket: string, fn: () => Promise<T>): Promise<T> {
    await this.open(bucket);
    try {
      return await fn();
    } catch (e) {
      if (isPolicyError(e)) this.note(splitBucket(bucket)?.tenant, true);
      throw e;
    }
  }

  async ping(): Promise<void> {
    // Only ListBuckets: a bucket that answers 403 by policy never makes the source look down.
    await this.call((abortSignal) => this.client.send(new ListBucketsCommand({}), { abortSignal }), "ping", { attempts: CHECK_ATTEMPTS });
  }

  async list(p: string, signal?: AbortSignal): Promise<SourceEntry[] & { truncated?: boolean }> {
    const at = await this.where(p, signal);
    if (!at) throw new FsError(404, "not found");
    if (at.kind === "root" || at.kind === "tenant") {
      const { names, truncated } = await this.bucketList(false, signal);
      const all = tenantsOf(names);
      const entries: SourceEntry[] = [];
      const tenants = new Map<string, string>(); // tenant -> a bucket to ask about the policy
      for (const [name, created] of [...names].sort(([x], [y]) => (x < y ? -1 : 1))) {
        const sp = splitBucket(name);
        if (at.kind === "root") {
          if (!sp) entries.push({ name: all.has(name) ? name + PLAIN_SUFFIX : name, type: "dir", size: 0, mtime: created, mode: 0o555 });
          else if (!tenants.has(sp.tenant)) tenants.set(sp.tenant, name);
        } else if (sp?.tenant === at.tenant) {
          tenants.set(at.tenant, tenants.get(at.tenant) ?? name);
          entries.push({ name: sp.bucket, type: "dir", size: 0, mtime: created, mode: 0o555 });
        }
      }
      // one question per tenant (six at a time): which of them the store hides by policy
      const asked = [...tenants.entries()];
      const hidden = new Map<string, boolean>();
      for (let i = 0; i < asked.length; i += POLICY_PROBES) {
        await Promise.all(asked.slice(i, i + POLICY_PROBES).map(async ([t, b]) => void hidden.set(t, await this.probe(b, signal))));
      }
      let out: SourceEntry[];
      if (at.kind === "tenant") out = entries.map((e) => (hidden.get(at.tenant) ? { ...e, locked: "policy" as const } : e));
      else {
        for (const [t] of tenants) entries.push({ name: t, type: "dir", size: 0, mtime: null, mode: 0o555, ...(hidden.get(t) ? { locked: "policy" as const } : {}) });
        out = entries.sort((x, y) => (x.name < y.name ? -1 : 1));
      }
      return truncated ? Object.assign(out, { truncated: true }) : out;
    }
    const prefix = this.prefixOf(at.key);
    const out: SourceEntry[] = [];
    let truncated = false;
    // Pages end at 1000 keys, or sooner (a byte or row cut). IsTruncated is the only end: a short page is not the last one.
    // A token that comes back is an error (a store that loops would never end); at MAX_LIST + 1 entries the listing stops and is marked cut.
    await this.seen(at.bucket, async () => {
      const tokens = new Set<string>();
      let token: string | undefined;
      let pages = 0;
      do {
        const r = await this.call(
          (abortSignal) =>
            this.client.send(
              new ListObjectsV2Command({ Bucket: at.bucket, Prefix: prefix, Delimiter: "/", MaxKeys: PAGE_KEYS, EncodingType: "url", ...(token ? { ContinuationToken: token } : {}) }),
              { abortSignal },
            ),
          "listing",
          { signal },
        );
        const enc = r.EncodingType === "url";
        const plus = plusIsSpaceIn([...(r.CommonPrefixes ?? []).map((d) => d.Prefix), ...(r.Contents ?? []).map((f) => f.Key)]);
        for (const d of r.CommonPrefixes ?? []) {
          const name = decodeKey(d.Prefix, enc, plus).slice(prefix.length).replace(/\/$/, "");
          if (name) out.push({ name, type: "dir", size: 0, mtime: null, mode: 0o555 });
        }
        for (const f of r.Contents ?? []) {
          const name = decodeKey(f.Key, enc, plus).slice(prefix.length);
          if (!name || name.endsWith("/")) continue; // the folder's own marker object
          out.push({ name, type: "file", size: f.Size ?? 0, mtime: f.LastModified?.getTime() ?? null, mode: 0o444 });
        }
        token = r.IsTruncated ? r.NextContinuationToken || undefined : undefined;
        if (r.IsTruncated && !token) throw new FsError(502, "the object store gave a cut listing without a next token");
        if (token && tokens.has(token)) throw new FsError(502, "the object store repeated a continuation token");
        if (token) tokens.add(token);
        if (out.length > MAX_LIST) {
          out.length = MAX_LIST + 1; // one more than the limit: enough to say the listing is cut
          truncated = true;
          break;
        }
        if (token && ++pages >= MAX_PAGES) {
          truncated = true; // pages of a row or two: stop after as many as MAX_LIST entries would need at the usual size, and say so
          break;
        }
      } while (token);
    });
    if (out.length === 0 && at.key !== "" && !(await this.stat(p))) throw new FsError(404, "not found");
    return truncated ? Object.assign(out, { truncated: true }) : out;
  }

  async stat(p: string): Promise<SourceStat | null> {
    const at = await this.where(p);
    if (!at) return null;
    const dir: SourceStat = { type: "dir", size: 0, mtime: null, mode: 0o555 };
    if (at.kind !== "bucket") return dir;
    if (at.key !== "") {
      try {
        const h = await this.seen(at.bucket, () => this.call((abortSignal) => this.client.send(new HeadObjectCommand({ Bucket: at.bucket, Key: at.key }), { abortSignal }), "stat"));
        this.rememberEtag(at.bucket, at.key, h.ETag);
        return { type: "file", size: h.ContentLength ?? 0, mtime: h.LastModified?.getTime() ?? null, mode: 0o444 };
      } catch (e) {
        // a HEAD answer has no body, so a policy 403 looks like any 403 here: ask once with a listing, which has one
        if (e instanceof FsError && e.status === 403 && !isPolicyError(e) && (await this.probe(at.bucket))) throw policyError();
        if (!(e instanceof FsError) || e.status !== 404) throw e;
      }
    }
    // a bucket, or a key prefix: it exists when at least one key sits below it
    try {
      const r = await this.seen(at.bucket, () => this.call((abortSignal) => this.client.send(new ListObjectsV2Command({ Bucket: at.bucket, Prefix: this.prefixOf(at.key), MaxKeys: 1, EncodingType: "url" }), { abortSignal }), "stat"));
      if (at.key === "") return dir; // an empty bucket is still a folder
      return (r.KeyCount ?? r.Contents?.length ?? 0) > 0 ? dir : null;
    } catch (e) {
      if (e instanceof FsError && e.status === 404) return null;
      throw e;
    }
  }

  /** ETags of objects seen by a HEAD a moment ago: a read that follows names the version it was sized against (If-Match). */
  private etags = new Map<string, { etag: string; at: number }>();
  private rememberEtag(bucket: string, key: string, etag: string | undefined) {
    const k = `${bucket}\0${key}`;
    this.etags.delete(k);
    if (etag) this.etags.set(k, { etag, at: Date.now() });
    if (this.etags.size > ETAG_KEEP) this.etags.delete(this.etags.keys().next().value as string);
  }

  async read(p: string, range?: { start: number; end: number }, signal?: AbortSignal): Promise<Readable> {
    const at = await this.where(p, signal);
    if (!at) throw new FsError(404, "not found");
    if (at.kind !== "bucket" || at.key === "") throw new FsError(400, "is a directory");
    const tag = `${at.bucket}\0${at.key}`;
    const known = this.etags.get(tag);
    const ifMatch = known && Date.now() - known.at < ETAG_TTL_MS ? known.etag : undefined;
    let r;
    try {
      r = await this.seen(at.bucket, () =>
        this.call(
          (abortSignal) =>
            this.client.send(
              new GetObjectCommand({ Bucket: at.bucket, Key: at.key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}), ...(ifMatch ? { IfMatch: ifMatch } : {}) }),
              { abortSignal },
            ),
          "read",
          { signal, deadline: false }, // a download has the idle watchdog instead: it may last as long as the consumer takes
        ),
      );
    } catch (e) {
      // the object is not the one the HEAD sized (412): forget that version, so the next read starts from a new HEAD
      if (ifMatch && e instanceof FsError && e.status === 409) this.etags.delete(tag);
      throw e;
    }
    if (!r.Body) throw new FsError(502, "remote read failed");
    // a Range was asked for: only 206 is the slice. A 200 is the whole object from a store that ignored the Range, and the caller would take it for the slice
    const wholeIsSlice = range && range.start === 0 && r.ContentLength === range.end + 1; // a 200 that is exactly the slice asked for
    if (range && r.$metadata?.httpStatusCode !== 206 && !wholeIsSlice) {
      (r.Body as Readable).destroy?.();
      throw new FsError(502, "the object store ignored the byte range");
    }
    return withIdleWatchdog(r.Body as Readable, this.bodyIdleMs);
  }

  async write(_p: string, body: Readable, _o?: unknown): Promise<number> {
    body.resume();
    throw new FsError(403, READ_ONLY);
  }
  async mkdir(): Promise<void> {
    throw new FsError(403, READ_ONLY);
  }
  async rename(): Promise<void> {
    throw new FsError(403, READ_ONLY);
  }
  async remove(): Promise<void> {
    throw new FsError(403, READ_ONLY);
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}
