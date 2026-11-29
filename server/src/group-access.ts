import type { Context } from "hono";
import type { SizeAccess } from "./props.ts";
import type { AgentGroups } from "./group-agent.ts";
import type { GroupRule } from "./group-rules.ts";
import type { StorageGroup } from "./group-types.ts";

export const RESTRICTED_NAME = "Other (no access)";

/**
 * The storage view of one account (sign-in on): a group stays only when the account may open every folder of its rule (`mayOpen`, the
 * same check as folder sizes: the account's own worker for a system account, its grants for a virtual one). The bytes of every other
 * group on a drive go into one "Other (no access)" remainder, with no name, no path and no IO labels of those groups, so the totals stay
 * right and nothing leaks. A drive, its sizes and its "Unattributed" part stay: the node itself is already open to the account. Its mount points
 * stay only where the account may open them.
 */
export async function restrictGroups(
  report: AgentGroups,
  rules: GroupRule[],
  mayOpen: (paths: string[]) => Promise<boolean[]>,
): Promise<AgentGroups> {
  const allowed = new Set<string>();
  // a drive's mount points are folder names too: they are named only to an account that may open them
  const folders = [...new Set([...rules.flatMap((rule) => rule.paths), ...report.drives.flatMap((drive) => drive.mounts)])];
  const answers = folders.length ? await mayOpen(folders) : [];
  const open = new Map(folders.map((p, i) => [p, answers[i] === true]));
  for (const rule of rules) if (rule.paths.every((p) => open.get(p) === true)) allowed.add(rule.name);
  const pathsOf = new Map(rules.map((rule) => [rule.name, rule.paths]));
  return {
    ...report,
    labels: report.labels.filter((label) => allowed.has(label.name)),
    drives: report.drives.map((drive) => {
      const kept: typeof drive.groups = [];
      let rest: StorageGroup | undefined;
      for (const group of drive.groups) {
        if (group.unattributed) kept.push(group);
        else if (allowed.has(group.name)) kept.push({ ...group, paths: pathsOf.get(group.name) });
        else {
          const { name: _name, ioDevices: _devices, io: _io, paths: _paths, ...hidden } = group;
          rest = rest ? {
            ...rest, bytes: rest.bytes + hidden.bytes, errors: rest.errors + hidden.errors,
            scannedAt: rest.scannedAt === null ? hidden.scannedAt : hidden.scannedAt === null ? rest.scannedAt : Math.min(rest.scannedAt, hidden.scannedAt),
            stale: rest.stale || hidden.stale, notStored: rest.notStored || hidden.notStored,
            hardLinks: rest.hardLinks === hidden.hardLinks ? rest.hardLinks : "unknown",
          } : { ...hidden, name: RESTRICTED_NAME, restricted: true };
        }
      }
      return { ...drive, mounts: drive.mounts.filter((m) => open.get(m) === true), groups: rest ? [...kept, rest] : kept };
    }),
  };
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
