import fs from "node:fs";
import path from "node:path";

/**
 * The agent's own state: the event journal's folder, and the store files it keeps in the index folder (or, without one, in the temporary folder). A write
 * there must not become an event, else each write of the journal would be an event that is written to the journal.
 *
 * A name alone does not say that a path is the agent's own: a user may have a folder called `changes-<node>` somewhere else. So a path counts only when the
 * folder it names is the very same folder (device and inode) as the agent's own one. The check is made once for each candidate and remembered.
 */
export interface OwnStateOptions {
  node: string;
  /** the agent's root, as the agent sees it: a virtual path is `root + path` */
  root: string;
  /** the journal's folder (null: the journal is in memory) */
  journalDir: string | null;
  /** the index folder that holds the stores (empty: none) */
  stateDir: string;
  /** the temporary folder, where the stores are made without an index folder */
  tmpDir: string;
}

const MAX_CACHE = 4096;

export type OwnStateCheck = ((virtual: string) => boolean) & {
  /** Fast chunk-level prefilter (for unescaped ASCII/UTF-8 chunks): false means no path in the chunk can match. */
  hasCandidate?: (chunk: Buffer) => boolean;
  /** Return the lowest byte offset >= `from` where any candidate needle appears in `chunk`, or -1. */
  nextCandidate?: (chunk: Buffer, from: number) => number;
};

export function ownState(o: OwnStateOptions): OwnStateCheck {
  const ids = new Map<string, string | null>();
  const identity = (p: string): string | null => {
    const hit = ids.get(p);
    if (hit) return hit;
    try {
      const st = fs.statSync(p);
      if (!st.isDirectory()) return null;
      const id = `${st.dev}:${st.ino}`;
      ids.set(p, id);
      return id;
    } catch {
      return null;
    }
  };
  const verdicts = new Map<string, boolean>();
  const same = (prefix: string, ref: string): boolean => {
    const key = `${ref}\0${prefix}`;
    const hit = verdicts.get(key);
    if (hit !== undefined) return hit;
    const a = identity(o.root === "/" ? prefix || "/" : o.root + prefix);
    const b = identity(ref);
    const v = a !== null && a === b;
    if (verdicts.size >= MAX_CACHE) verdicts.clear();
    verdicts.set(key, v);
    return v;
  };
  const journalPart = o.journalDir ? "/" + path.basename(o.journalDir) : null;
  const storeP1 = `index-${o.node}.db`;
  const storeP2 = `sizes-${o.node}.db`;
  const storeP3 = `jobs-${o.node}.db`;
  const spillP1 = `filedeck-index-${process.pid}-`;
  const spillP2 = `filedeck-sizes-${process.pid}-`;
  const spillP3 = `filedeck-jobs-${process.pid}-`;
  // Collapse the three store needles (`index|sizes|jobs-<node>.db`) and three
  // spill needles (`filedeck-index|sizes|jobs-<pid>-`) into sound common
  // substrings so chunk prefiltering runs 2-3 native memmem passes instead of 7.
  const needles: Buffer[] = [];
  if (journalPart) needles.push(Buffer.from(journalPart, "utf8"));
  if (o.stateDir) needles.push(Buffer.from(`-${o.node}.db`, "utf8"));
  needles.push(Buffer.from("/filedeck-", "utf8"));
  const check: OwnStateCheck = (virtual) => {
    // Build a prefix only for a matching name. Joining every prefix twice made
    // even unrelated changes cost quadratic time in the depth of the directory.
    if (journalPart && o.journalDir && virtual.indexOf(journalPart) >= 0) {
      for (let at = virtual.indexOf(journalPart); at >= 0; at = virtual.indexOf(journalPart, at + journalPart.length)) {
        const end = at + journalPart.length;
        if ((end === virtual.length || virtual.charCodeAt(end) === 47) && same(virtual.slice(0, end), o.journalDir)) return true;
      }
    }
    const slash = virtual.lastIndexOf("/");
    const c = virtual.charCodeAt(slash + 1);
    if (o.stateDir && (c === 105 || c === 115 || c === 106)) {
      const start = slash + 1;
      if ((virtual.startsWith(storeP1, start) || virtual.startsWith(storeP2, start) || virtual.startsWith(storeP3, start)) && same(virtual.slice(0, slash), o.stateDir)) return true;
    } else if (c === 102) {
      const start = slash + 1;
      if ((virtual.startsWith(spillP1, start) || virtual.startsWith(spillP2, start) || virtual.startsWith(spillP3, start)) && same(virtual.slice(0, slash), o.tmpDir)) return true;
    }
    return false;
  };
  check.hasCandidate = (chunk: Buffer): boolean => {
    for (let i = 0; i < needles.length; i++) {
      if (chunk.indexOf(needles[i]!) >= 0) return true;
    }
    return false;
  };
  check.nextCandidate = (chunk: Buffer, from: number): number => {
    let best = -1;
    for (let i = 0; i < needles.length; i++) {
      const hit = chunk.indexOf(needles[i]!, from);
      if (hit >= 0 && (best < 0 || hit < best)) best = hit;
    }
    return best;
  };
  return check;
}
