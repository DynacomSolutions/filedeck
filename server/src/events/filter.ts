import { FsError } from "../fsops.ts";
import { GLOB_SKIP, compileGlobs, type Matcher } from "../glob.ts";
import { CONTROL_KINDS, KINDS, type Matchable } from "./types.ts";

/**
 * A subscriber's filter, evaluated in the agent before any byte is sent. Every part is optional; an event passes when it passes all parts
 * that are given (a part with several values passes when any one value matches, except `label`, which needs every key to match).
 *  - `prefix`: the event's path (or, for a move, the path it came from) is the prefix or is below it
 *  - `glob`: the event's path (or its old path) matches one of the globs (the matcher of the folder compare, see glob.ts: linear time)
 *  - `kind`: one of the kinds
 *  - `type`: `file` or `dir`
 *  - `label`: `key:value`; the same key twice means either value
 * Control events (overflow, reset, ready) always pass: a client that filters must still learn that it has to look again.
 */
export interface FilterSpec {
  prefix?: string[];
  glob?: string[];
  kind?: string[];
  type?: string;
  label?: string[];
}

const MAX_VALUES = 32;
const MAX_LEN = 4096;

const B_KIND = Buffer.from(',"kind":"');
const B_DIR = Buffer.from('","dir":');
const B_PATH = Buffer.from(',"path":"');
const B_LABELS = Buffer.from(',"labels":');

export const ENTRY_KIND_BIT: Record<string, number> = {
  create: 1,
  delete: 2,
  modify: 4,
  close_write: 8,
  attrib: 16,
};

function bufEquals(buf: Buffer, off: number, lit: Buffer): boolean {
  if (off + lit.length > buf.length) return false;
  for (let i = 0; i < lit.length; i++) if (buf[off + i] !== lit[i]) return false;
  return true;
}

/** Identify a plain entry kind directly from UTF-8 bytes (0 = not a simple entry kind, -1 = control kind). */
function kindCodeBuf(buf: Buffer, start: number, len: number): number {
  const c0 = buf[start];
  if (len === 6) {
    if (c0 === 0x63 && buf[start + 1] === 0x72 && buf[start + 2] === 0x65 && buf[start + 3] === 0x61 && buf[start + 4] === 0x74 && buf[start + 5] === 0x65) return 1; // create
    if (c0 === 0x64 && buf[start + 1] === 0x65 && buf[start + 2] === 0x6c && buf[start + 3] === 0x65 && buf[start + 4] === 0x74 && buf[start + 5] === 0x65) return 2; // delete
    if (c0 === 0x6d && buf[start + 1] === 0x6f && buf[start + 2] === 0x64 && buf[start + 3] === 0x69 && buf[start + 4] === 0x66 && buf[start + 5] === 0x79) return 4; // modify
    if (c0 === 0x61 && buf[start + 1] === 0x74 && buf[start + 2] === 0x74 && buf[start + 3] === 0x72 && buf[start + 4] === 0x69 && buf[start + 5] === 0x62) return 16; // attrib
  } else if (len === 11) {
    if (c0 === 0x63 && buf.toString("latin1", start, start + 11) === "close_write") return 8;
  } else if (len === 5) {
    if ((c0 === 0x72 && buf[start + 1] === 0x65 && buf[start + 2] === 0x73 && buf[start + 3] === 0x65 && buf[start + 4] === 0x74) ||
        (c0 === 0x72 && buf[start + 1] === 0x65 && buf[start + 2] === 0x61 && buf[start + 3] === 0x64 && buf[start + 4] === 0x79)) return -1;
  } else if (len === 8 && c0 === 0x6f && buf.toString("latin1", start, start + 8) === "overflow") {
    return -1;
  }
  return 0;
}

const list = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null || v === "") return [];
  const a = Array.isArray(v) ? v : [v];
  if (a.length > MAX_VALUES) throw new FsError(400, `filter: at most ${MAX_VALUES} values for ${what}`);
  for (const x of a) if (typeof x !== "string" || x.length > MAX_LEN) throw new FsError(400, `filter: ${what} must be text of at most ${MAX_LEN} characters`);
  return a as string[];
};

export class Filter {
  readonly spec: FilterSpec;
  private prefixes: string[];
  private prefixBufs: Buffer[];
  private globs: Matcher | null;
  private kinds: ReadonlySet<string> | null;
  private kindMask = 0;
  private type: "file" | "dir" | null;
  private labelTokens?: string[][];
  private labelBufTokens?: Buffer[][];
  private labels: Map<string, Set<string>> | null;

  /** Throws FsError 400 on a bad filter. */
  constructor(input: FilterSpec = {}) {
    const prefix = list(input.prefix, "prefix");
    const glob = list(input.glob, "glob");
    const kind = list(input.kind, "kind").flatMap((k) => k.split(",")).map((k) => k.trim()).filter(Boolean);
    const label = list(input.label, "label");
    for (const k of kind) if (!(KINDS as readonly string[]).includes(k)) throw new FsError(400, `filter: unknown kind "${k}"`);
    if (input.type !== undefined && input.type !== "" && input.type !== "file" && input.type !== "dir") throw new FsError(400, 'filter: type is "file" or "dir"');
    this.prefixes = prefix.map((p) => {
      if (!p.startsWith("/")) throw new FsError(400, "filter: a prefix is an absolute path");
      return p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;
    });
    this.prefixBufs = this.prefixes.map((p) => Buffer.from(p, "utf8"));
    this.globs = glob.length ? compileGlobs(glob, false) : null;
    this.kinds = kind.length ? new Set(kind) : null;
    if (this.kinds) {
      for (const k of this.kinds) this.kindMask |= ENTRY_KIND_BIT[k] ?? 0;
    }
    this.type = input.type === "file" || input.type === "dir" ? input.type : null;
    if (label.length) {
      this.labels = new Map();
      for (const l of label) {
        const i = l.indexOf(":");
        if (i <= 0) throw new FsError(400, 'filter: a label is "key:value"');
        const k = l.slice(0, i);
        let s = this.labels.get(k);
        if (!s) this.labels.set(k, (s = new Set()));
        s.add(l.slice(i + 1));
      }
      this.labelTokens = Array.from(this.labels, ([key, values]) =>
        Array.from(values, value => JSON.stringify(key) + ":" + JSON.stringify(value)));
      this.labelBufTokens = this.labelTokens.map((alts) => alts.map((t) => Buffer.from(t, "utf8")));
    } else this.labels = null;
    this.spec = { ...(prefix.length ? { prefix } : {}), ...(glob.length ? { glob } : {}), ...(kind.length ? { kind } : {}), ...(this.type ? { type: this.type } : {}), ...(label.length ? { label } : {}) };
  }

  get empty(): boolean {
    return !this.prefixes.length && !this.globs && !this.kinds && !this.type && !this.labels;
  }

  match(e: Matchable): boolean {
    const k = e.kind;
    if (k === "overflow" || k === "reset" || k === "ready") return true;
    if (this.kinds && !this.kinds.has(k)) return false;
    if (this.type && e.dir !== (this.type === "dir")) return false;
    // a move matches by the labels of either place, as it does by the path of either place
    if (this.labels && !this.labelsMatch(e.labels) && !(e.from !== undefined && this.labelsMatch(e.fromLabels))) return false;
    if (this.prefixes.length && !this.underPrefix(e.path) && !this.underPrefix(e.from)) return false;
    if (this.globs && !this.globHit(e)) return false;
    return true;
  }

  /** Zero-allocation match for ordinary entry events (create/delete/modify/close_write/attrib) against a raw path slice. */
  matchEntryBuf(kindBit: number, dir: boolean, buf: Buffer, pStart: number, pEnd: number, labels: Record<string, string> | undefined): boolean {
    if (this.kinds && (this.kindMask & kindBit) === 0) return false;
    if (this.type && dir !== (this.type === "dir")) return false;
    if (this.labels && !this.labelsMatch(labels)) return false;
    if (this.prefixBufs.length && !this.underPrefixBuf(buf, pStart, pEnd)) return false;
    if (this.globs && this.globs.test(buf.toString("utf8", pStart + 1, pEnd), dir) !== true) return false;
    return true;
  }

  /** Fast buffer-level filter for journal replay: avoids UTF-8 string decoding and JSON.parse on rejected lines. */
  matchLineBuffer(buf: Buffer): boolean {
    if (this.empty) return true;
    // Any backslash (JSON escape) or unexpected prefix falls back to JSON.parse.
    if (buf.length > 40 && buf[0] === 0x7b && buf.indexOf(0x5c) < 0) {
      const kPos = buf.indexOf(B_KIND, 15);
      if (kPos > 0) {
        const kStart = kPos + B_KIND.length;
        const kEnd = buf.indexOf(0x22, kStart);
        if (kEnd > kStart) {
          const code = kindCodeBuf(buf, kStart, kEnd - kStart);
          if (code === -1) return true; // control kind
          if (code > 0 && bufEquals(buf, kEnd, B_DIR)) {
            const dOff = kEnd + B_DIR.length;
            let dir: boolean;
            let pField: number;
            if (buf[dOff] === 0x74 && buf[dOff + 1] === 0x72 && buf[dOff + 2] === 0x75 && buf[dOff + 3] === 0x65) {
              dir = true;
              pField = dOff + 4;
            } else if (buf[dOff] === 0x66 && buf[dOff + 1] === 0x61 && buf[dOff + 2] === 0x6c && buf[dOff + 3] === 0x73 && buf[dOff + 4] === 0x65) {
              dir = false;
              pField = dOff + 5;
            } else {
              return this.match(JSON.parse(buf.toString("utf8")) as Matchable);
            }
            if (bufEquals(buf, pField, B_PATH)) {
              const pStart = pField + B_PATH.length;
              const pEnd = buf.indexOf(0x22, pStart);
              if (pEnd >= pStart && (buf[pEnd + 1] === 0x7d || bufEquals(buf, pEnd + 1, B_LABELS))) {
                if (this.kinds && (this.kindMask & code) === 0) return false;
                if (this.type && dir !== (this.type === "dir")) return false;
                if (this.prefixBufs.length && !this.underPrefixBuf(buf, pStart, pEnd)) return false;
                if (!this.labels && !this.globs) return true;
                if (this.labelBufTokens) {
                  for (const alts of this.labelBufTokens) {
                    let hit = false;
                    for (const tok of alts) {
                      if (buf.indexOf(tok, pEnd) >= 0) { hit = true; break; }
                    }
                    if (!hit) return false;
                  }
                }
              }
            }
          }
        }
      }
    }
    return this.match(JSON.parse(buf.toString("utf8")) as Matchable);
  }

  /** Journal lines have the fixed field order of encodeLine. Only fast-path
   * plain entry paths. Escapes, moves and unfamiliar layouts use the normal
   * decoder. Label tokens can reject a line, never grant a match. */
  matchLine(line: string): boolean {
    if (this.empty) return true;
    if (line.length > 40 && line.charCodeAt(0) === 0x7b && !line.includes("\\")) {
      const kPos = line.indexOf(',"kind":"', 15);
      if (kPos > 0) {
        const kStart = kPos + 9;
        const kEnd = line.indexOf('"', kStart);
        if (kEnd > kStart && line.startsWith('","dir":', kEnd)) {
          const kind = line.slice(kStart, kEnd);
          if (CONTROL_KINDS.has(kind)) return true;
          const code = ENTRY_KIND_BIT[kind] ?? 0;
          if (code > 0) {
            const dOff = kEnd + 8;
            let dir: boolean;
            let pField: number;
            if (line.startsWith("true", dOff)) { dir = true; pField = dOff + 4; }
            else if (line.startsWith("false", dOff)) { dir = false; pField = dOff + 5; }
            else return this.match(JSON.parse(line) as Matchable);
            if (line.startsWith(',"path":"', pField)) {
              const pStart = pField + 9;
              const pEnd = line.indexOf('"', pStart);
              if (pEnd >= pStart && (line.charCodeAt(pEnd + 1) === 0x7d || line.startsWith(',"labels":', pEnd + 1))) {
                if (this.kinds && (this.kindMask & code) === 0) return false;
                if (this.type && dir !== (this.type === "dir")) return false;
                if (this.prefixes.length && !this.underPrefix(line.slice(pStart, pEnd))) return false;
                if (!this.labels && !this.globs) return true;
                if (this.labelTokens) {
                  for (const alternatives of this.labelTokens) {
                    if (!alternatives.some(token => line.includes(token, pEnd))) return false;
                  }
                }
              }
            }
          }
        }
      }
    }
    return this.match(JSON.parse(line) as Matchable);
  }

  private labelsMatch(labels: Record<string, string> | undefined): boolean {
    if (!labels) return false;
    for (const [k, vs] of this.labels!) if (!vs.has(labels[k] as string)) return false;
    return true;
  }

  private underPrefix(p: string | undefined): boolean {
    if (p === undefined) return false;
    for (const x of this.prefixes) if (x === "/" || p === x || (p.startsWith(x) && p.charCodeAt(x.length) === 47)) return true;
    return false;
  }

  private underPrefixBuf(buf: Buffer, start: number, end: number): boolean {
    const plen = end - start;
    for (let k = 0; k < this.prefixBufs.length; k++) {
      const x = this.prefixBufs[k]!;
      const xlen = x.length;
      if (xlen === 1 && x[0] === 0x2f) return true;
      if (plen < xlen) continue;
      if (plen > xlen && buf[start + xlen] !== 0x2f) continue;
      if (buf[start + xlen - 1] !== x[xlen - 1]) continue;
      let match = true;
      for (let i = 0; i < xlen - 1; i++) {
        if (buf[start + i] !== x[i]) { match = false; break; }
      }
      if (match) return true;
    }
    return false;
  }

  private globHit(e: Matchable): boolean {
    const g = this.globs!;
    if (e.path !== undefined && g.test(e.path.slice(1), e.dir) === true) return true;
    if (e.from !== undefined && g.test(e.from.slice(1), e.dir) === true) return true;
    return false;
  }

  /** the query string that sends this filter to another agent (the hub's fan-in) */
  toParams(into: URLSearchParams = new URLSearchParams()): URLSearchParams {
    for (const [k, v] of Object.entries(this.spec)) for (const x of Array.isArray(v) ? v : [v]) into.append(k, x as string);
    return into;
  }
}

export { GLOB_SKIP };

/** The filter a query string asks for: `prefix`, `glob`, `kind` (also comma separated), `type` and `label`, each as often as needed. */
export function filterFromParams(q: URLSearchParams): Filter {
  const type = q.getAll("type");
  if (type.length > 1) throw new FsError(400, "filter: type is given once");
  return new Filter({ prefix: q.getAll("prefix"), glob: q.getAll("glob"), kind: q.getAll("kind"), label: q.getAll("label"), ...(type[0] ? { type: type[0] } : {}) });
}
