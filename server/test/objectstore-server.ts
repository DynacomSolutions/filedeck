import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface StoredObject {
  body: Buffer;
  mtime: Date;
}
export interface StoreRequest {
  method: string;
  path: string;
  query: string;
  host: string;
  range?: string;
  /** the request was signed correctly (SigV4, service s3, path style) */
  verified: boolean;
}
export interface FixtureOptions {
  accessKeyId: string;
  secretAccessKey: string;
  /** the region the keys are scoped to; a request signed for another one fails */
  region?: string;
  /** every bucket and its objects (keys with `/` make prefixes) */
  buckets: Record<string, Record<string, string | Buffer>>;
  /** the most entries (keys plus common prefixes) one page holds; the real service cuts at 250 rows or 4 MiB. Default 250 */
  cutRows?: number;
  /** answer the first N requests with 503 SlowDown (or all of them with Infinity) */
  slowDown?: number;
  /** answer every GetObject with a Range with 416 InvalidRange (the object shrank) */
  rangeError?: boolean;
  /** allowed clock skew in seconds; the real service uses 900 */
  skew?: number;
  /** write a space as %20 in url-encoded listings, not as `+` (S3 writes `+`) */
  percentSpaces?: boolean;
  /** tenants (the part of a `<tenant>.<bucket>` name before the dot) that the store hides by policy: every request on their buckets is 403 AccessDenied "hidden by policy (read_all_exclude_tenants)", ListBuckets still names them */
  policyTenants?: string[];
  /** a bucket or a key that answers 403 AccessDenied */
  denyBucket?: string;
}
export interface FixtureStore {
  port: number;
  endpoint: string;
  requests: StoreRequest[];
  /** how many requests were refused with 503 SlowDown so far */
  slowed: number;
  close(): Promise<void>;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sha256 = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");
const hmac = (k: Buffer | string, d: string) => createHmac("sha256", k).update(d).digest();
/** `encoding-type=url`: keys are percent-encoded (the slash stays), as the real service sends them */
const urlEnc = (s: string, plus = true) => s.split("/").map((x) => (plus ? encodeURIComponent(x).replace(/%20/g, "+") : encodeURIComponent(x))).join("/");

/**
 * A small in-process S3 over memory that speaks what FileDeck needs and checks the SigV4 signature of every request:
 * ListBuckets, ListObjectsV2 (prefix, delimiter, continuation-token, start-after, max-keys, encoding-type=url, cut pages),
 * HeadObject and GetObject with Range (206, 416). Path style only: a request whose Host names a bucket fails.
 * Failures are injected through the options (SlowDown, InvalidRange, clock skew, AccessDenied).
 */
export async function startObjectStore(o: FixtureOptions): Promise<FixtureStore> {
  const region = o.region ?? "auto";
  const cut = o.cutRows ?? 250;
  const skew = (o.skew ?? 900) * 1000;
  const data = new Map<string, Map<string, StoredObject>>();
  const born = new Date("2026-01-02T03:04:05.000Z");
  for (const [b, objs] of Object.entries(o.buckets)) {
    data.set(b, new Map(Object.entries(objs).map(([k, v]) => [k, { body: Buffer.isBuffer(v) ? v : Buffer.from(v), mtime: new Date(born.getTime() + k.length * 60_000) }])));
  }
  const requests: StoreRequest[] = [];
  let slowed = 0;
  let seen = 0;

  const xml = (res: http.ServerResponse, code: number, body: string, extra: Record<string, string> = {}) => {
    res.writeHead(code, { "content-type": "application/xml", ...extra });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
  };
  const err = (res: http.ServerResponse, code: number, name: string, head = false) =>
    head ? (res.writeHead(code), res.end()) : xml(res, code, `<Error><Code>${name}</Code><Message>${name}</Message></Error>`);

  /** SigV4 verification as the service does it; returns the error code when the request fails it. */
  function verify(req: http.IncomingMessage, url: URL): string | null {
    const auth = String(req.headers.authorization ?? "");
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
    if (!m) return "AccessDenied";
    const [, akid, day, rg, service, signedList, signature] = m as unknown as string[];
    if (akid !== o.accessKeyId) return "InvalidAccessKeyId";
    if (service !== "s3" || rg !== region) return "AuthorizationHeaderMalformed";
    const stamp = String(req.headers["x-amz-date"] ?? "");
    const t = Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (!Number.isFinite(t) || Math.abs(Date.now() - t) > skew) return "RequestTimeTooSkewed";
    if (stamp.slice(0, 8) !== day) return "AuthorizationHeaderMalformed";
    const signed = signedList!.split(";");
    // host and every x-amz-* header the client sent must be signed
    if (!signed.includes("host")) return "AccessDenied";
    for (const h of Object.keys(req.headers)) if (h.startsWith("x-amz-") && h !== "x-amz-security-token" && !signed.includes(h)) return "AccessDenied";
    if (req.headers["x-amz-security-token"] !== undefined && !signed.includes("x-amz-security-token")) return "AccessDenied";
    const headers = signed.map((h) => `${h}:${String(req.headers[h] ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
    const rawPath = (req.url ?? "/").split("?")[0]!;
    const rawQuery = (req.url ?? "").includes("?") ? (req.url as string).slice((req.url as string).indexOf("?") + 1) : "";
    const query = rawQuery
      .split("&")
      .filter(Boolean)
      .map((p) => (p.includes("=") ? p : p + "="))
      .sort()
      .join("&");
    const payload = String(req.headers["x-amz-content-sha256"] ?? "");
    const canonical = [req.method, rawPath, query, headers, signed.join(";"), payload].join("\n");
    const scope = `${day}/${rg}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
    const key = hmac(hmac(hmac(hmac("AWS4" + o.secretAccessKey, day!), rg!), "s3"), "aws4_request");
    const want = createHmac("sha256", key).update(toSign).digest("hex");
    void url;
    return want === signature ? null : "SignatureDoesNotMatch";
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const log: StoreRequest = { method: req.method ?? "", path: url.pathname, query: url.search.slice(1), host: String(req.headers.host ?? ""), ...(req.headers.range ? { range: String(req.headers.range) } : {}), verified: false };
    requests.push(log);
    req.resume();
    const head = req.method === "HEAD";
    const bad = verify(req, url);
    if (bad) return err(res, bad === "InvalidAccessKeyId" || bad === "SignatureDoesNotMatch" || bad === "RequestTimeTooSkewed" || bad === "AccessDenied" ? 403 : 400, bad, head);
    // path style only: the Host is the endpoint itself, never `<bucket>.<endpoint>`
    if (log.host !== `127.0.0.1:${(server.address() as AddressInfo).port}`) return err(res, 400, "InvalidRequest", head);
    log.verified = true;
    if (o.slowDown !== undefined && seen++ < o.slowDown) {
      slowed++;
      return err(res, 503, "SlowDown", head);
    }
    const segs = url.pathname.split("/").slice(1);
    const bucket = segs[0] ? decodeURIComponent(segs[0]) : "";
    const key = segs.slice(1).map(decodeURIComponent).join("/");
    if (req.method !== "GET" && req.method !== "HEAD") return err(res, 405, "MethodNotAllowed", head);

    if (bucket === "") {
      let body = `<ListAllMyBucketsResult><Owner><ID>tenant</ID><DisplayName>tenant</DisplayName></Owner><Buckets>`;
      for (const b of data.keys()) body += `<Bucket><Name>${esc(b)}</Name><CreationDate>${born.toISOString()}</CreationDate></Bucket>`;
      return xml(res, 200, body + "</Buckets></ListAllMyBucketsResult>");
    }
    const objs = data.get(bucket);
    if (!objs) return err(res, 404, "NoSuchBucket", head);
    if (o.denyBucket === bucket) return err(res, 403, "AccessDenied", head);
    if (o.policyTenants?.includes(bucket.slice(0, bucket.indexOf(".")))) {
      if (head) return (res.writeHead(403), res.end());
      return xml(res, 403, `<Error><Code>AccessDenied</Code><Message>hidden by policy (read_all_exclude_tenants)</Message></Error>`);
    }

    if (key === "" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const delim = url.searchParams.get("delimiter") ?? "";
      const max = Math.max(1, Math.min(Number(url.searchParams.get("max-keys") ?? 1000), 1000));
      const startAfter = url.searchParams.get("start-after") ?? "";
      const token = url.searchParams.get("continuation-token");
      const enc = url.searchParams.get("encoding-type") === "url";
      const out = (s: string) => esc(enc ? urlEnc(s, !o.percentSpaces) : s);
      // the entries in key order: a key, or the common prefix that holds it (once)
      const entries: ({ k: string; obj: StoredObject } | { p: string })[] = [];
      let lastPrefix = "";
      for (const k of [...objs.keys()].sort()) {
        if (!k.startsWith(prefix) || k <= startAfter) continue;
        const rest = k.slice(prefix.length);
        const at = delim ? rest.indexOf(delim) : -1;
        if (at >= 0) {
          const p = prefix + rest.slice(0, at + delim.length);
          if (p !== lastPrefix) entries.push({ p }), (lastPrefix = p);
        } else entries.push({ k, obj: objs.get(k)! });
      }
      const from = token ? Number(Buffer.from(token, "base64url").toString()) : 0;
      const take = Math.min(max, cut);
      const page = entries.slice(from, from + take);
      const more = from + take < entries.length;
      let body = `<ListBucketResult><Name>${esc(bucket)}</Name><Prefix>${out(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys>`;
      if (delim) body += `<Delimiter>${esc(delim)}</Delimiter>`;
      if (enc) body += `<EncodingType>url</EncodingType>`;
      body += `<IsTruncated>${more}</IsTruncated>`;
      if (token) body += `<ContinuationToken>${esc(token)}</ContinuationToken>`;
      if (more) body += `<NextContinuationToken>${Buffer.from(String(from + take)).toString("base64url")}</NextContinuationToken>`;
      for (const e of page) {
        if ("k" in e) body += `<Contents><Key>${out(e.k)}</Key><LastModified>${e.obj.mtime.toISOString()}</LastModified><ETag>"x"</ETag><Size>${e.obj.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      }
      for (const e of page) if ("p" in e) body += `<CommonPrefixes><Prefix>${out(e.p)}</Prefix></CommonPrefixes>`;
      return xml(res, 200, body + "</ListBucketResult>");
    }

    const obj = objs.get(key);
    if (!obj) return err(res, 404, head ? "NotFound" : "NoSuchKey", head);
    const h = { "last-modified": obj.mtime.toUTCString(), "accept-ranges": "bytes", etag: '"x"', "content-type": "application/octet-stream" };
    const r = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (r && !head) {
      const start = Number(r[1]);
      const end = r[2] === "" ? obj.body.length - 1 : Math.min(Number(r[2]), obj.body.length - 1);
      if (o.rangeError || start >= obj.body.length || end < start) {
        res.writeHead(416, { "content-type": "application/xml", "content-range": `bytes */${obj.body.length}` });
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidRange</Code><Message>The requested range is not satisfiable</Message></Error>`);
      }
      const part = obj.body.subarray(start, end + 1);
      res.writeHead(206, { ...h, "content-length": part.length, "content-range": `bytes ${start}-${end}/${obj.body.length}` });
      return res.end(part);
    }
    res.writeHead(200, { ...h, "content-length": obj.body.length });
    return res.end(head ? undefined : obj.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    get slowed() {
      return slowed;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
