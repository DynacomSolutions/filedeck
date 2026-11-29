import { Readable } from "node:stream";
import { GetObjectCommand, HeadObjectCommand, ListBucketsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { FsError } from "../fsops.ts";
import { cleanVirtual } from "../paths.ts";
import { s3Error } from "./s3.ts";
import type { Credentials, SourceBackend, SourceConfig, SourceEntry, SourceStat } from "./types.ts";

/** The longest a store may take to answer one call before it counts as down. */
const CONNECT_TIMEOUT_MS = 10_000;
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

type Where = { kind: "root" } | { kind: "tenant"; tenant: string } | { kind: "bucket"; bucket: string; key: string; tenant?: string };

type SdkError = { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };

/** 503 SlowDown and its kin: the store asks the client to slow down and try again. */
export function isSlowDown(e: unknown): boolean {
  const err = e as SdkError;
  const status = err.$metadata?.httpStatusCode;
  return err.name === "SlowDown" || err.name === "ServiceUnavailable" || err.name === "Throttling" || err.name === "ThrottlingException" || err.name === "RequestLimitExceeded" || status === 503 || status === 429;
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
  if (isPolicy(e)) return policyError();
  if (isSlowDown(e)) return new FsError(503, "the object store is busy, try again soon");
  switch (err.name) {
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
  return s3Error(e, what);
}

/**
 * Keys come back URL-encoded (`encoding-type=url`) so that control characters survive the XML 1.0 answer, and the SDK does not
 * decode them. S3 writes a space as `+` and a plus as `%2B`; a `%20` space is read the same way. A bad escape leaves the text as it is.
 */
const decodeKey = (k: string | undefined, encoded: boolean): string => {
  if (!k || !encoded) return k ?? "";
  try {
    return decodeURIComponent(k.replace(/\+/g, " "));
  } catch {
    return k;
  }
};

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

  constructor(cfg: SourceConfig, creds: () => Promise<Credentials>, retry?: Partial<RetryPolicy>) {
    const o = (cfg.options ?? {}) as ObjectStoreOptions;
    this.retry = { ...DEFAULT_RETRY, ...retry };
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
      requestHandler: { requestTimeout: 0, connectionTimeout: CONNECT_TIMEOUT_MS } as never,
      credentials: async () => {
        const c = await creds();
        if (!c.accessKeyId || !c.secretAccessKey) throw Object.assign(new Error("missing"), { name: "CredentialsProviderError" });
        // an expiry makes the SDK ask again, so a rotated Secret is picked up without a restart
        return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.token ? { sessionToken: c.token } : {}), expiration: new Date(Date.now() + 10 * 60_000) };
      },
    });
  }

  /** One call with SlowDown retries (exponential backoff with jitter) and a mapped error. */
  private async call<T>(fn: () => Promise<T>, what: string): Promise<T> {
    const { attempts, baseMs, maxMs } = this.retry;
    const sleep = this.retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let n = 1; ; n++) {
      try {
        return await fn();
      } catch (e) {
        if (n < attempts && (isSlowDown(e) || isTransient(e))) {
          await sleep(Math.min(maxMs, baseMs * 2 ** (n - 1)) * (0.5 + Math.random() / 2));
          continue;
        }
        throw storeError(e, what);
      }
    }
  }

  /** `ListBuckets` as a map name -> creation time, kept for a short while: every path below `/` is resolved against it. */
  private bucketCache?: { at: number; names: Map<string, number | null> };
  private async bucketMap(force = false): Promise<Map<string, number | null>> {
    const c = this.bucketCache;
    if (c && Date.now() - c.at < (force ? 2_000 : BUCKETS_TTL_MS)) return c.names;
    const names = new Map<string, number | null>();
    let token: string | undefined;
    do {
      const r = await this.call(() => this.client.send(new ListBucketsCommand({ ...(token ? { ContinuationToken: token } : {}) })), "listing");
      for (const b of r.Buckets ?? []) if (b.Name) names.set(b.Name, b.CreationDate?.getTime() ?? null);
      token = r.ContinuationToken || undefined;
    } while (token);
    this.bucketCache = { at: Date.now(), names };
    return names;
  }

  /**
   * Where a virtual path points. The store names its buckets `<tenant>.<bucket>`, and the tree groups them by tenant:
   * `/` holds the tenants (and buckets whose name does not split at a single dot), `/<tenant>` the buckets, `/<tenant>/<bucket>/<key>` the objects.
   */
  private async where(p: string, again = true): Promise<Where | null> {
    const parts = cleanVirtual(p);
    if (parts.length === 0) return { kind: "root" };
    const names = await this.bucketMap(!again);
    const a = parts[0]!;
    if (names.has(a) && !splitBucket(a)) return { kind: "bucket", bucket: a, key: parts.slice(1).join("/") };
    if ([...names.keys()].some((n) => splitBucket(n)?.tenant === a)) {
      if (parts.length === 1) return { kind: "tenant", tenant: a };
      const name = `${a}.${parts[1]}`;
      if (names.has(name) && splitBucket(name)) return { kind: "bucket", bucket: name, key: parts.slice(2).join("/"), tenant: a };
    }
    // a bucket made a moment ago: look once more at a fresh list
    return again ? this.where(p, false) : null;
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
  private async probe(bucket: string): Promise<boolean> {
    const tenant = splitBucket(bucket)?.tenant;
    const known = tenant ? this.locked.get(tenant) : undefined;
    if (known && Date.now() - known.at < (known.hidden ? POLICY_TTL_MS : OPEN_TTL_MS)) return known.hidden;
    try {
      await this.call(() => this.client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1, EncodingType: "url" })), "probe");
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
    await this.call(() => this.client.send(new ListBucketsCommand({})), "ping");
  }

  async list(p: string): Promise<SourceEntry[]> {
    const at = await this.where(p);
    if (!at) throw new FsError(404, "not found");
    if (at.kind === "root" || at.kind === "tenant") {
      const names = await this.bucketMap();
      const entries: SourceEntry[] = [];
      const tenants = new Map<string, string>(); // tenant -> a bucket to ask about the policy
      for (const [name, created] of [...names].sort(([x], [y]) => (x < y ? -1 : 1))) {
        const sp = splitBucket(name);
        if (at.kind === "root") {
          if (!sp) entries.push({ name, type: "dir", size: 0, mtime: created, mode: 0o555 });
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
        await Promise.all(asked.slice(i, i + POLICY_PROBES).map(async ([t, b]) => void hidden.set(t, await this.probe(b))));
      }
      if (at.kind === "tenant") return entries.map((e) => (hidden.get(at.tenant) ? { ...e, locked: "policy" as const } : e));
      for (const [t] of tenants) entries.push({ name: t, type: "dir", size: 0, mtime: null, mode: 0o555, ...(hidden.get(t) ? { locked: "policy" as const } : {}) });
      return entries.sort((x, y) => (x.name < y.name ? -1 : 1));
    }
    const prefix = this.prefixOf(at.key);
    const out: SourceEntry[] = [];
    let token: string | undefined;
    // Pages end at 1000 keys, or sooner (a byte or row cut). IsTruncated is the only end: a short page is not the last one.
    await this.seen(at.bucket, async () => {
      do {
        const r = await this.call(
          () =>
            this.client.send(
              new ListObjectsV2Command({ Bucket: at.bucket, Prefix: prefix, Delimiter: "/", MaxKeys: PAGE_KEYS, EncodingType: "url", ...(token ? { ContinuationToken: token } : {}) }),
            ),
          "listing",
        );
        const enc = r.EncodingType === "url";
        for (const d of r.CommonPrefixes ?? []) {
          const name = decodeKey(d.Prefix, enc).slice(prefix.length).replace(/\/$/, "");
          if (name) out.push({ name, type: "dir", size: 0, mtime: null, mode: 0o555 });
        }
        for (const f of r.Contents ?? []) {
          const name = decodeKey(f.Key, enc).slice(prefix.length);
          if (!name || name.endsWith("/")) continue; // the folder's own marker object
          out.push({ name, type: "file", size: f.Size ?? 0, mtime: f.LastModified?.getTime() ?? null, mode: 0o444 });
        }
        token = r.IsTruncated ? r.NextContinuationToken || undefined : undefined;
        if (r.IsTruncated && !token) throw new FsError(502, "the object store gave a cut listing without a next token");
      } while (token);
    });
    if (out.length === 0 && at.key !== "" && !(await this.stat(p))) throw new FsError(404, "not found");
    return out;
  }

  async stat(p: string): Promise<SourceStat | null> {
    const at = await this.where(p);
    if (!at) return null;
    const dir: SourceStat = { type: "dir", size: 0, mtime: null, mode: 0o555 };
    if (at.kind !== "bucket") return dir;
    if (at.key !== "") {
      try {
        const h = await this.seen(at.bucket, () => this.call(() => this.client.send(new HeadObjectCommand({ Bucket: at.bucket, Key: at.key })), "stat"));
        return { type: "file", size: h.ContentLength ?? 0, mtime: h.LastModified?.getTime() ?? null, mode: 0o444 };
      } catch (e) {
        // a HEAD answer has no body, so a policy 403 looks like any 403 here: ask once with a listing, which has one
        if (e instanceof FsError && e.status === 403 && !isPolicyError(e) && (await this.probe(at.bucket))) throw policyError();
        if (!(e instanceof FsError) || e.status !== 404) throw e;
      }
    }
    // a bucket, or a key prefix: it exists when at least one key sits below it
    try {
      const r = await this.seen(at.bucket, () => this.call(() => this.client.send(new ListObjectsV2Command({ Bucket: at.bucket, Prefix: this.prefixOf(at.key), MaxKeys: 1, EncodingType: "url" })), "stat"));
      if (at.key === "") return dir; // an empty bucket is still a folder
      return (r.KeyCount ?? r.Contents?.length ?? 0) > 0 ? dir : null;
    } catch (e) {
      if (e instanceof FsError && e.status === 404) return null;
      throw e;
    }
  }

  async read(p: string, range?: { start: number; end: number }): Promise<Readable> {
    const at = await this.where(p);
    if (!at) throw new FsError(404, "not found");
    if (at.kind !== "bucket" || at.key === "") throw new FsError(400, "is a directory");
    const r = await this.seen(at.bucket, () =>
      this.call(() => this.client.send(new GetObjectCommand({ Bucket: at.bucket, Key: at.key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) })), "read"),
    );
    if (!r.Body) throw new FsError(502, "remote read failed");
    return r.Body as Readable;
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
