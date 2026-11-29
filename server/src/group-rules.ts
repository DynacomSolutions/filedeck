import { readFileSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, posix } from "node:path";

export interface GroupRule {
  name: string;
  paths: string[];
  exclude: string[];
  labels: Record<string, string>;
}

/** The name of the part of a drive that an account may not open (group-access.ts). */
export const RESTRICTED_NAME = "Other (no access)";
/** Names a rule may not take: the chart makes these parts itself, and a rule with one would clash with it. */
const RESERVED_NAMES = ["unattributed", RESTRICTED_NAME.toLowerCase()];

export const containsPath = (parent: string, child: string): boolean =>
  parent === child || child.startsWith(parent === "/" ? "/" : parent + "/");

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function prefixes(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("expected an array of path prefixes");
  return [...new Set(value.map((p: unknown) => {
    if (typeof p !== "string" || !p.startsWith("/") || /[\0]/.test(p) || p.includes("\\") || p.split("/").includes("..")) {
      throw new Error("expected an absolute path prefix");
    }
    return posix.normalize(p).replace(/\/$/, "") || "/";
  }))];
}

export function parseGroupRules(text: string, node: string): GroupRule[] {
  return rulesForNode(object(JSON.parse(text)), node);
}

function rulesForNode(byNode: Record<string, unknown>, node: string): GroupRule[] {
  if (!Object.hasOwn(byNode, node)) return [];
  const raw = byNode[node];
  if (!Array.isArray(raw)) throw new Error("expected a list of group rules");
  const owners = new Set<string>();
  const names = new Set<string>();
  return raw.map((item: unknown) => {
    const rule = object(item);
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    if (!name || names.has(name)) throw new Error("group names must be nonempty and unique per node");
    if (RESERVED_NAMES.includes(name.toLowerCase())) throw new Error(`the group name "${name}" is reserved for the chart`);
    names.add(name);
    const paths = prefixes(rule.paths);
    if (!paths.length) throw new Error("a group needs at least one path");
    for (const p of paths) {
      if (owners.has(p)) throw new Error("each path prefix can have only one owner");
      owners.add(p);
    }
    const exclude = prefixes(rule.exclude ?? []);
    if (exclude.some((p) => !paths.some((base) => base !== p && containsPath(base, p)))) {
      throw new Error("excluded prefixes must be below a group path");
    }
    const labels: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(object(rule.labels ?? {}))) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || key.startsWith("__") || key === "node" ||
        typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error("expected exact IO labels with nonempty values");
      }
      labels[key] = value;
    }
    return { name, paths, exclude, labels };
  });
}

export function loadGroupRules(file: string | undefined, node: string): GroupRule[] {
  return file ? parseGroupRules(readFileSync(file, "utf8"), node) : [];
}

export function loadGroupRulesByNode(file: string | undefined, nodes: string[]): Map<string, GroupRule[]> {
  if (!file) return new Map();
  const byNode = object(JSON.parse(readFileSync(file, "utf8")));
  return new Map(nodes.map((node) => [node, rulesForNode(byNode, node)]));
}

/**
 * The rules of one agent as the rules file holds them now. `watch` follows the file by the file system's change events (the directory is watched, so the swap of a
 * mounted ConfigMap is seen too): no timer, no polling. A file that does not parse leaves the rules as they were, and says so; the next change is read again.
 * `onChange` runs with the new rules only when they differ from the ones before.
 */
export class GroupRulesFile {
  private rules: GroupRule[];
  private text: string;
  private watcher?: FSWatcher;
  private scheduled = false;
  /** how many times the file was read for an event (tests) */
  reads = 0;

  constructor(
    private readonly file: string,
    private readonly node: string,
    private readonly o: { onChange?: (rules: GroupRule[]) => void; log?: (line: string) => void; initial?: GroupRule[] } = {},
  ) {
    this.text = JSON.stringify(o.initial ?? []);
    this.rules = o.initial ?? [];
    if (!o.initial) this.reload(false);
  }

  get current(): GroupRule[] {
    return this.rules;
  }

  /** Reads the file again. True when the rules changed. */
  reload(notify = true): boolean {
    this.reads++;
    let next: GroupRule[];
    try {
      next = loadGroupRules(this.file, this.node);
    } catch (error) {
      this.o.log?.(`groups: the rules file was not read, the rules stay as they were (${(error as Error).message})`);
      return false;
    }
    const text = JSON.stringify(next);
    if (text === this.text) return false;
    this.text = text;
    this.rules = next;
    if (notify) this.o.onChange?.(next);
    return true;
  }

  watch(): void {
    if (this.watcher) return;
    try {
      // (the directory, not the file: a mounted ConfigMap replaces the file by swapping a link, and an editor replaces it by renaming)
      // Only an event for the rules file, or for `..data` (the link a mounted ConfigMap swaps), reads the file; the other files of the folder are not its business.
      // The events of one change come in a burst: they are read once, after the burst.
      const names = new Set([basename(this.file), "..data"]);
      this.watcher = watch(dirname(this.file), { persistent: false }, (_event, name) => {
        if (name !== null && name !== undefined && !names.has(String(name))) return;
        if (this.scheduled) return;
        this.scheduled = true;
        // (once the events that arrived together are all seen: a microtask would run after each event one by one)
        setImmediate(() => {
          this.scheduled = false;
          this.reload();
        });
      });
      this.watcher.on("error", (error) => {
        this.o.log?.(`groups: the rules file is no longer watched (${error.message})`);
        this.close();
      });
    } catch (error) {
      this.o.log?.(`groups: the rules file is not watched (${(error as Error).message})`);
    }
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }
}
