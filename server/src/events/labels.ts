/**
 * Labels from path templates. A template is a path whose segments are either text (must match exactly) or `{name}` (matches any one segment
 * and gives it to the label `name`): `/srv/repos/{org}/{repo}`. A path below the template's depth gets the labels of every folder level it
 * passes, so every file inside `/srv/repos/acme/app` has `org=acme` and `repo=app`. Matching is by whole segments, never by a regular
 * expression, so a template can neither stall the process nor be used to attack it.
 *
 * When several templates match a path, the one with the most text segments wins (the more specific one); on a tie, the first one written.
 * So `/srv/repos/.worktrees/{org}/{task}/{repo}` wins over `/srv/repos/{org}/{repo}` for a path below `.worktrees`.
 */

interface Template {
  /** per segment: text, or null for a `{name}` */
  text: (string | null)[];
  textBuf: (Buffer | null)[];
  names: (string | null)[];
  literals: number;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const MAX_TEMPLATES = 64;
const MAX_SEGMENTS = 16;
const BUF_CACHE_SIZE = 512;
const BUF_CACHE_MASK = BUF_CACHE_SIZE - 1;

export interface LabelEntry {
  readonly labels: Record<string, string>;
  readonly json: string;
  readonly jsonBuf: Buffer;
  /** Pre-encoded `","labels":<json>}\n` suffix for the direct-to-stage event encoder. */
  readonly tailBuf: Buffer;
  readonly ascii: boolean;
}

interface LabelBufSlot {
  key: Buffer;
  entry: LabelEntry | undefined;
}

const jsonByLabels = new WeakMap<Record<string, string>, { json: string; ascii: boolean }>();

export function cachedLabelsJson(labels: Record<string, string>): { json: string; ascii: boolean } | undefined {
  return jsonByLabels.get(labels);
}

function isAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function segEqualsBuf(buf: Buffer, segStart: number, segLen: number, lit: Buffer): boolean {
  if (lit.length !== segLen) return false;
  if (segLen > 0 && buf[segStart + segLen - 1] !== lit[segLen - 1]) return false;
  for (let i = 0; i < segLen - 1; i++) {
    if (buf[segStart + i] !== lit[i]) return false;
  }
  return true;
}

function hashSlice(buf: Buffer, start: number, end: number): number {
  let h = 2166136261;
  for (let i = start; i < end; i++) {
    h = Math.imul(h ^ buf[i]!, 16777619);
  }
  return h;
}

export class LabelRules {
  private templates: Template[] = [];
  private cache = new Map<string, LabelEntry | null>();
  private bufCache: (LabelBufSlot | undefined)[] = new Array(BUF_CACHE_SIZE);
  private allLo = 0;
  private allHi = 0;
  private firstLit = false;
  private firstByteOk = new Uint8Array(256);
  private firstSingle: Buffer | null = null;

  /** `spec`: templates separated by a line feed, a semicolon or a comma. Throws on a bad template (so a typo in a setting is seen at start-up). */
  constructor(spec: string | string[] = []) {
    const list = (Array.isArray(spec) ? spec : spec.split(/[\n;,]/)).map((s) => s.trim()).filter(Boolean);
    if (list.length > MAX_TEMPLATES) throw new Error(`at most ${MAX_TEMPLATES} label templates`);
    for (const raw of list) {
      if (!raw.startsWith("/")) throw new Error(`label template must start with "/": ${raw}`);
      const segs = raw.split("/").filter(Boolean);
      if (!segs.length || segs.length > MAX_SEGMENTS) throw new Error(`label template has 1 to ${MAX_SEGMENTS} segments: ${raw}`);
      const t: Template = { text: [], textBuf: [], names: [], literals: 0 };
      const seen = new Set<string>();
      for (const s of segs) {
        const m = /^\{([^{}]*)\}$/.exec(s);
        if (m) {
          if (!NAME.test(m[1]!) || seen.has(m[1]!)) throw new Error(`bad or repeated label name in template: ${raw}`);
          seen.add(m[1]!);
          t.text.push(null);
          t.textBuf.push(null);
          t.names.push(m[1]!);
        } else {
          if (s.includes("{") || s.includes("}")) throw new Error(`a label name takes a whole segment: ${raw}`);
          t.text.push(s);
          t.textBuf.push(Buffer.from(s, "utf8"));
          t.names.push(null);
          t.literals++;
        }
      }
      const idx = this.templates.length;
      if (idx < 32) this.allLo |= 1 << idx;
      else this.allHi |= 1 << (idx - 32);
      this.templates.push(t);
    }
    if (this.templates.length > 0 && this.templates.every((t) => t.textBuf[0] !== null)) {
      this.firstLit = true;
      let common: string | null = this.templates[0]!.text[0]!;
      for (const t of this.templates) {
        const b0 = t.textBuf[0]!;
        if (b0.length > 0) this.firstByteOk[b0[0]!] = 1;
        if (common !== null && t.text[0] !== common) common = null;
      }
      this.firstSingle = common !== null ? this.templates[0]!.textBuf[0]! : null;
    }
  }

  get empty(): boolean {
    return this.templates.length === 0;
  }

  /** The labels of a virtual path, or undefined. The same object comes back for paths that share their first segments (do not change it). */
  labels(p: string): Record<string, string> | undefined {
    return this.entry(p)?.labels;
  }

  /** Like `labels(p)`, also returning the pre-encoded JSON object string for the hot event encoder. */
  entry(p: string): LabelEntry | undefined {
    const n = this.templates.length;
    if (!n) return undefined;
    let lo = this.allLo;
    let hi = this.allHi;
    let pos = 1;
    let segIdx = 0;
    let maxNeeded = 0;
    let minLen = 99;
    let keyEnd = p.length;
    const plen = p.length;
    while (pos < plen) {
      const slash = p.indexOf("/", pos);
      const segEnd = slash < 0 ? plen : slash;
      if (segEnd === pos) {
        // Empty segment (`//`): skip just like `split("/").filter(Boolean)`.
        pos = segEnd + 1;
        continue;
      }
      const seg = p.slice(pos, segEnd);
      maxNeeded = 0;
      minLen = 99;
      for (let t = 0; t < n; t++) {
        const bit = t < 32 ? (lo & (1 << t)) : (hi & (1 << (t - 32)));
        if (!bit) continue;
        const tmpl = this.templates[t]!;
        const tlen = tmpl.text.length;
        if (segIdx < tlen) {
          const lit = tmpl.text[segIdx];
          if (lit !== null && lit !== seg) {
            if (t < 32) lo &= ~(1 << t);
            else hi &= ~(1 << (t - 32));
            continue;
          }
        }
        if (tlen > maxNeeded) maxNeeded = tlen;
        if (tlen < minLen) minLen = tlen;
      }
      if ((lo | hi) === 0) return undefined;
      segIdx++;
      keyEnd = segEnd;
      if (segIdx >= maxNeeded) break;
      if (slash < 0) break;
      pos = slash + 1;
    }
    if (segIdx < minLen) return undefined;
    const head = keyEnd === plen ? p : p.slice(0, keyEnd);
    let hit = this.cache.get(head);
    if (hit === undefined) {
      hit = this.compute(head);
      if (this.cache.size >= 20_000) this.cache.delete(this.cache.keys().next().value as string);
      this.cache.set(head, hit);
    }
    return hit ?? undefined;
  }

  /** Zero-allocation buffer variant of `entry(p)` for raw UTF-8/ASCII event paths starting with `/`. */
  entryBuf(buf: Buffer, start: number, end: number): LabelEntry | undefined {
    const n = this.templates.length;
    if (!n) return undefined;
    if (this.firstLit) {
      const p = start + 1;
      if (p >= end) return undefined;
      const c0 = buf[p]!;
      if (c0 !== 0x2f) {
        if (!this.firstByteOk[c0]) return undefined;
        const fs = this.firstSingle;
        if (fs !== null) {
          const flen = fs.length;
          const segEnd = p + flen;
          if (segEnd > end || (segEnd < end && buf[segEnd] !== 0x2f) || !segEqualsBuf(buf, p, flen, fs)) {
            return undefined;
          }
        }
      }
    }
    let lo = this.allLo;
    let hi = this.allHi;
    let pos = start + 1;
    let segIdx = 0;
    let maxNeeded = 0;
    let minLen = 99;
    let keyEnd = end;
    while (pos < end) {
      let segEnd = pos;
      while (segEnd < end && buf[segEnd] !== 0x2f) segEnd++;
      const segLen = segEnd - pos;
      if (segLen === 0) {
        // Double slash (`//`): delegate to string path so cache key normalization stays exact.
        return this.entry(buf.toString("utf8", start, end));
      }
      maxNeeded = 0;
      minLen = 99;
      for (let t = 0; t < n; t++) {
        const bit = t < 32 ? (lo & (1 << t)) : (hi & (1 << (t - 32)));
        if (!bit) continue;
        const tmpl = this.templates[t]!;
        const tlen = tmpl.textBuf.length;
        if (segIdx < tlen) {
          const lit = tmpl.textBuf[segIdx]!;
          if (lit !== null && !segEqualsBuf(buf, pos, segLen, lit)) {
            if (t < 32) lo &= ~(1 << t);
            else hi &= ~(1 << (t - 32));
            continue;
          }
        }
        if (tlen > maxNeeded) maxNeeded = tlen;
        if (tlen < minLen) minLen = tlen;
      }
      if ((lo | hi) === 0) return undefined;
      segIdx++;
      keyEnd = segEnd;
      if (segIdx >= maxNeeded) break;
      pos = segEnd + 1;
    }
    if (segIdx < minLen) return undefined;
    const keyLen = keyEnd - start;
    const slotIdx = hashSlice(buf, start, keyEnd) & BUF_CACHE_MASK;
    const slot = this.bufCache[slotIdx];
    if (slot && segEqualsBuf(buf, start, keyLen, slot.key)) return slot.entry;
    const head = buf.toString("utf8", start, keyEnd);
    let hit = this.cache.get(head);
    if (hit === undefined) {
      hit = this.compute(head);
      if (this.cache.size >= 20_000) this.cache.delete(this.cache.keys().next().value as string);
      this.cache.set(head, hit);
    }
    const res = hit ?? undefined;
    this.bufCache[slotIdx] = { key: Buffer.from(buf.subarray(start, keyEnd)), entry: res };
    return res;
  }

  private compute(head: string): LabelEntry | null {
    const segs = head.split("/").filter(Boolean);
    let best: Template | null = null;
    for (const t of this.templates) {
      if (segs.length < t.text.length) continue;
      let ok = true;
      for (let i = 0; i < t.text.length && ok; i++) ok = t.text[i] === null ? true : t.text[i] === segs[i];
      if (ok && (!best || t.literals > best.literals)) best = t;
    }
    if (!best) return null;
    const out: Record<string, string> = {};
    for (let i = 0; i < best.names.length; i++) if (best.names[i]) out[best.names[i]!] = segs[i]!;
    const json = JSON.stringify(out);
    const ascii = isAsciiString(json);
    jsonByLabels.set(out, { json, ascii });
    const jsonBuf = Buffer.from(json, "utf8");
    const tailBuf = Buffer.from(`","labels":${json}}\n`, "utf8");
    return { labels: out, json, jsonBuf, tailBuf, ascii };
  }
}
