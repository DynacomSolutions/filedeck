import type { Context } from "hono";
import { DISK_ACCESS_HEADER } from "./disk-history-types.ts";
import type { SizeAccess } from "./props.ts";
import type { AgentGroups } from "./group-agent.ts";
import { RESTRICTED_NAME, type GroupRule } from "./group-rules.ts";
import type { StorageGroup } from "./group-types.ts";

export { RESTRICTED_NAME };

/** One part of a drive that an account may not open: the sizes add up, and nothing else is kept. */
function foldInto(rest: StorageGroup | undefined, hidden: Omit<StorageGroup, "name">): StorageGroup {
  if (!rest) return { ...hidden, name: RESTRICTED_NAME, restricted: true };
  return {
    ...rest, bytes: rest.bytes + hidden.bytes, errors: rest.errors + hidden.errors,
    scannedAt: rest.scannedAt === null ? hidden.scannedAt : hidden.scannedAt === null ? rest.scannedAt : Math.min(rest.scannedAt, hidden.scannedAt),
    stale: rest.stale || hidden.stale, notStored: rest.notStored || hidden.notStored,
    hardLinks: rest.hardLinks === hidden.hardLinks ? rest.hardLinks : "unknown",
  };
}

/**
 * The storage view of one account (sign-in on), by what it may open (`mayOpen`: the same check as folder sizes, the account's own worker
 * for a system account, its grants for a virtual one).
 * - A group stays only when the account may open every folder of its rule. The bytes of the other groups on a drive go into one
 *   "No access" part, with no name, no path and no IO labels, so the totals stay right.
 * - A drive stays only when the account may open one of its mount points or one of its groups. Its mount points are named only where the
 *   account may open them. Every other drive of the node folds into one node-level "No access" drive: its size only, with no
 *   device, model, mount, capacity, overage or Unattributed figure.
 */
export async function restrictGroups(
  report: AgentGroups,
  rules: GroupRule[],
  mayOpen: (paths: string[]) => Promise<boolean[]>,
): Promise<AgentGroups> {
  const allowed = new Set<string>();
  const folders = [...new Set([...rules.flatMap((rule) => rule.paths), ...report.drives.flatMap((drive) => drive.mounts)])];
  const answers = folders.length ? await mayOpen(folders) : [];
  const open = new Map(folders.map((p, i) => [p, answers[i] === true]));
  for (const rule of rules) if (rule.paths.every((p) => open.get(p) === true)) allowed.add(rule.name);
  const pathsOf = new Map(rules.map((rule) => [rule.name, rule.paths]));
  const drives: typeof report.drives = [];
  let folded: StorageGroup | undefined;
  for (const drive of report.drives) {
    const mounts = drive.mounts.filter((m) => open.get(m) === true);
    if (!mounts.length && !drive.groups.some((group) => !group.unattributed && allowed.has(group.name))) {
      for (const { name: _name, ioDevices: _devices, io: _io, paths: _paths, scanning: _s, unattributed: _u, ...hidden } of drive.groups) folded = foldInto(folded, hidden);
      continue;
    }
    const kept: typeof drive.groups = [];
    let rest: StorageGroup | undefined;
    for (const group of drive.groups) {
      if (group.unattributed) kept.push(group);
      else if (allowed.has(group.name)) kept.push({ ...group, paths: pathsOf.get(group.name) });
      else {
        const { name: _name, ioDevices: _devices, io: _io, paths: _paths, scanning: _s, ...hidden } = group;
        rest = foldInto(rest, hidden);
      }
    }
    drives.push({ ...drive, mounts, groups: rest ? [...kept, rest] : kept });
  }
  if (folded) {
    drives.push({ id: "restricted", devices: [], mounts: [], usedBytes: null, capacityBytes: null, overageBytes: 0, restricted: true, groups: [folded] });
  }
  return { ...report, labels: report.labels.filter((label) => allowed.has(label.name)), drives };
}

/** The folders (as paths on the node) of each rule, for the full view: an administrator opens every group. */
export function withGroupPaths(report: AgentGroups, rules: GroupRule[]): AgentGroups {
  const pathsOf = new Map(rules.map((rule) => [rule.name, rule.paths]));
  return {
    ...report,
    drives: report.drives.map((drive) => ({
      ...drive,
      groups: drive.groups.map((group) => group.unattributed || !pathsOf.has(group.name) ? group : { ...group, paths: pathsOf.get(group.name) }),
    })),
  };
}

/**
 * The check for `restrictGroups`, the one that folder sizes use (props.ts `SizeAccess`): the account's own worker says which folders it can
 * open (`canList`: the system account's own rights, or a virtual account's, under its grants), and a virtual account is also held to its
 * grants (`inside`). Without the means to check (no workers), nothing can be opened: the view fails closed.
 */
export function mayOpenFor(c: Context, access: Pick<SizeAccess, "canList" | "inside"> | undefined): (paths: string[]) => Promise<boolean[]> {
  return async (paths) => {
    if (!access?.canList) return paths.map(() => false);
    const listed = await access.canList(c, paths);
    return Promise.all(paths.map(async (p, i) => {
      if (listed[i] !== true) return false;
      try {
        await access.inside?.(c, p, true);
        return true;
      } catch {
        return false;
      }
    }));
  };
}

/**
 * `GET /api/groups` on an agent. With sign-in off, or a claim from the hub for the full view (`storageGroups`: an administrator, or the
 * read-only token), every group with its folders. With a `storageView` claim, only what the account may open (`restrictGroups`). Any
 * other call is refused. An error of the check (an account's worker that does not answer) is thrown, never turned into a view.
 */
export async function groupsAnswer(
  c: Context,
  o: { auth: boolean; rules: GroupRule[]; read: () => Promise<AgentGroups>; access: Pick<SizeAccess, "canList" | "inside"> | undefined },
): Promise<Response> {
  const claim = c.get("user");
  if (o.auth && claim?.storageGroups !== true && claim?.storageView !== true) return c.json({ error: "administrators only" }, 403);
  const report = await o.read();
  const headers = { "cache-control": "no-store" };
  if (!o.auth || claim?.storageGroups === true) return c.json(withGroupPaths(report, o.rules), 200, headers);
  const restricted = await restrictGroups(report, o.rules, mayOpenFor(c, o.access));
  return c.json(restricted, 200, o.access?.canList ? { ...headers, [DISK_ACCESS_HEADER]: "1" } : headers);
}
