import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import type { Config } from "./config.ts";
import { insideGrants, type Grant } from "./grant-guard.ts";
import { resolveInRoot } from "./paths.ts";

export const CLEANUP_CANDIDATES_PATH = "/api/v1/mac/cleanup-candidates";

export interface CleanupItem {
  path: string;
  bytes: number;
  links: number;
}

export interface CleanupGroup {
  id: string;
  category: string;
  reason: string;
  items: CleanupItem[];
  total_bytes: number;
}

interface Source {
  id: string;
  category: string;
  reason: string;
  belowHome: string;
  olderThanDays?: number;
}

/** Well-known cache and build-output folders that are safe to clear (mirrors desktop local_fs.rs). */
const SOURCES: readonly Source[] = [
  {
    id: "cache-linux",
    category: "caches",
    reason: "Application caches that programs rebuild when they need them",
    belowHome: ".cache",
  },
  {
    id: "cache-macos",
    category: "caches",
    reason: "Application caches that programs rebuild when they need them",
    belowHome: "Library/Caches",
  },
  {
    id: "xcode",
    category: "build-cache",
    reason: "Xcode build output that the next build creates again",
    belowHome: "Library/Developer/Xcode/DerivedData",
  },
  {
    id: "downloads",
    category: "downloads",
    reason: "Downloads that nobody has changed for ninety days",
    belowHome: "Downloads",
    olderThanDays: 90,
  },
  {
    id: "downloads-android",
    category: "downloads",
    reason: "Downloads that nobody has changed for ninety days",
    belowHome: "Download",
    olderThanDays: 90,
  },
  {
    id: "npm",
    category: "build-cache",
    reason: "Package downloads that the package manager fetches again",
    belowHome: ".npm/_cacache",
  },
  {
    id: "cargo",
    category: "build-cache",
    reason: "Rust crate downloads that Cargo fetches again",
    belowHome: ".cargo/registry/cache",
  },
];

const DEFAULT_MIN_BYTES = 8 * 1024 * 1024;
const WALK_BUDGET_MS = 2_000;
const MAX_WALK_ENTRIES = 50_000;

async function walkBytes(realPath: string, deadline: number): Promise<number> {
  let st;
  try {
    st = await fs.lstat(realPath);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return Math.max((st.blocks ?? 0) * 512, st.size);

  let total = 0;
  let seen = 0;
  const stack: string[] = [realPath];
  while (stack.length > 0 && seen < MAX_WALK_ENTRIES && Date.now() < deadline) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (seen++ >= MAX_WALK_ENTRIES || Date.now() >= deadline) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else {
        try {
          const cst = await fs.lstat(full);
          total += Math.max((cst.blocks ?? 0) * 512, cst.size);
        } catch {
          // ignore disappeared or unreadable entries
        }
      }
    }
  }
  return total;
}

/** Candidate virtual base folders inside `root` where a user's well-known cache directories may live. */
function candidateBases(root: string, explicitHomes?: readonly string[]): string[] {
  const out: string[] = [];
  const add = (v: string) => {
    const norm = v === "/" ? "/" : v.replace(/\/+$/, "");
    if (!out.includes(norm)) out.push(norm);
  };
  if (explicitHomes) {
    for (const h of explicitHomes) add(h);
    return out;
  }
  const home = process.env.HOME || os.homedir();
  const rootNorm = path.resolve(root);
  if (home) {
    const homeNorm = path.resolve(home);
    if (rootNorm === "/") {
      add(homeNorm);
    } else if (homeNorm === rootNorm) {
      add("/");
    } else if (homeNorm.startsWith(rootNorm + path.sep)) {
      add("/" + homeNorm.slice(rootNorm.length + 1).split(path.sep).join("/"));
    }
  }
  add("/");
  return out;
}

export interface ScanCleanupOptions {
  grants?: readonly Grant[];
  minBytes?: number;
  nowMs?: number;
  homes?: readonly string[];
}

/**
 * Scan well-known cleanup folders inside `root` that the caller is permitted to read.
 * Enforces `root` confinement (no symlink escape) and virtual-account `grants`.
 */
export async function scanCleanupCandidates(root: string, opts: ScanCleanupOptions = {}): Promise<CleanupGroup[]> {
  const minBytes = opts.minBytes ?? DEFAULT_MIN_BYTES;
  const nowMs = opts.nowMs ?? Date.now();
  const grants = opts.grants;
  const bases = candidateBases(root, opts.homes);
  const groups: CleanupGroup[] = [];
  const seenDirs = new Set<string>();

  for (const src of SOURCES) {
    const items: CleanupItem[] = [];
    for (const base of bases) {
      const virtualDir = base === "/" ? `/${src.belowHome}` : `${base}/${src.belowHome}`;
      if (grants && !insideGrants(root, [...grants], virtualDir)) continue;
      let resolved;
      try {
        resolved = resolveInRoot(root, virtualDir, { followFinal: true });
      } catch {
        continue;
      }
      if (seenDirs.has(resolved.real)) continue;
      seenDirs.add(resolved.real);
      let entries;
      try {
        entries = await fs.readdir(resolved.real, { withFileTypes: true });
      } catch {
        continue;
      }
      const deadline = Date.now() + WALK_BUDGET_MS;
      for (const ent of entries) {
        const childVirtual = `${resolved.virtual}/${ent.name}`;
        if (grants && !insideGrants(root, [...grants], childVirtual, true)) continue;
        let childResolved;
        try {
          childResolved = resolveInRoot(root, childVirtual, { followFinal: false });
        } catch {
          continue;
        }
        let st;
        try {
          st = await fs.lstat(childResolved.real);
        } catch {
          continue;
        }
        if (src.olderThanDays !== undefined) {
          const ageMs = nowMs - st.mtimeMs;
          if (ageMs < src.olderThanDays * 86_400_000) continue;
        }
        const bytes = await walkBytes(childResolved.real, deadline);
        if (bytes >= minBytes) {
          items.push({ path: childResolved.virtual, bytes, links: 0 });
        }
      }
    }
    if (items.length === 0) continue;
    items.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    const total_bytes = items.reduce((s, i) => s + i.bytes, 0);
    groups.push({
      id: src.id,
      category: src.category,
      reason: src.reason,
      items,
      total_bytes,
    });
  }
  return groups;
}

export function registerCleanupCandidateRoutes(app: Hono, cfg: Config, grants?: readonly Grant[]): void {
  app.get(CLEANUP_CANDIDATES_PATH, async (c) => {
    const groups = await scanCleanupCandidates(cfg.root, { grants });
    return c.json(groups, 200, { "Cache-Control": "no-store" });
  });
}
