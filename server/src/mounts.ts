import { execFile } from "node:child_process";
import type { Stats, StatsFs } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isReservedName } from "./paths.ts";

export interface Mount {
  device: string;
  mountpoint: string;
  fstype: string;
  total: number;
  used: number;
  free: number;
  /** true for NFS, SMB/CIFS, other network filesystems and every FUSE mount (which is usually a remote or cloud drive) */
  network: boolean;
  /** human label when `network`, e.g. "NFS", "SMB/CIFS", "SSHFS", "FUSE" */
  netKind?: string;
  /** a network mount that did not answer statfs in time (stale or unreachable); sizes are 0 */
  unreachable?: boolean;
  /** the agent refuses changes under this mount point (FILEDECK_READONLY) */
  readOnly?: boolean;
  /** A mount under a container runtime folder, included on request. */
  runtime?: true;
  group?: true;
  count?: number;
  sampled?: true;
  aliases?: { mountpoint: string; device: string }[];
  walkedBytes?: number;
  walkedAt?: number;
  unaccountedBytes?: number;
}

const NET_FS: Record<string, string> = {
  nfs: "NFS", nfs4: "NFS", cifs: "SMB/CIFS", smb3: "SMB/CIFS", smbfs: "SMB/CIFS", afs: "AFS", ceph: "CephFS",
  glusterfs: "GlusterFS", lustre: "Lustre", "9p": "9P", ncpfs: "NCP", ocfs2: "OCFS2", gfs2: "GFS2",
};
const FUSE_KIND: Record<string, string> = {
  sshfs: "SSHFS", rclone: "rclone", s3fs: "S3 (s3fs)", davfs2: "WebDAV", gcsfuse: "GCS", goofys: "S3 (goofys)",
  curlftpfs: "FTP", glusterfs: "GlusterFS", cephfs: "CephFS", "ceph-fuse": "CephFS", nfs: "NFS", smb: "SMB/CIFS",
};

/** Classify a mount as a network drive. Returns the label, or null for local filesystems. */
export function networkKind(fstype: string): string | null {
  if (NET_FS[fstype]) return NET_FS[fstype];
  if (fstype === "fuse" || fstype.startsWith("fuse.")) {
    const sub = fstype.slice(5);
    return FUSE_KIND[sub] ?? "FUSE";
  }
  return null;
}

const PSEUDO = new Set([
  "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "securityfs", "debugfs", "tracefs",
  "configfs", "fusectl", "pstore", "bpf", "autofs", "mqueue", "hugetlbfs", "binfmt_misc", "efivarfs",
  "overlay", "overlayfs", "squashfs", "nsfs", "ramfs", "rpc_pipefs", "selinuxfs",
]);

export function isDataMount({ fstype, network, runtime }: Partial<Pick<Mount, "fstype" | "network" | "runtime">>): boolean {
  return !network && (typeof fstype !== "string" ||
    (!networkKind(fstype) && !PSEUDO.has(fstype) && !(runtime && (fstype === "tmpfs" || fstype === "shm"))));
}
const HIDDEN_PREFIXES = [
  "/proc", "/sys", "/dev", "/run/user", "/run/k3s", "/run/netns", "/var/lib/kubelet", "/var/lib/rancher",
  "/var/lib/containerd", "/var/lib/docker", "/snap",
];

export function unescapeMount(s: string): string {
  return s.includes("\\") ? s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8))) : s;
}

/** Mount points under these never hold user files, even when trash discovery looks at every real filesystem. */
const RUNTIME_PREFIXES = ["/proc", "/sys", "/dev", "/run/user", "/run/k3s", "/run/netns", "/var/lib/kubelet", "/var/lib/rancher", "/var/lib/containerd", "/var/lib/docker"];

function kubeletBase(kubeletPodsDir = ""): string {
  const pods = kubeletPodsDir.replace(/\/+$/, "");
  return pods.endsWith("/pods") ? pods.slice(0, -"/pods".length) || pods : pods;
}

/**
 * `all` keeps every real filesystem the trash can live on (a tmpfs outside /tmp, a snap or similar mount): the file
 * manager hides those from the drive list, but a trashed item there is stored on that volume and must still be found.
 */
export function parseMounts(text: string, opts: { all?: boolean; kubeletPodsDir?: string } = {}) {
  const kubeletDir = kubeletBase(opts.kubeletPodsDir);
  return parseMountTable(text).filter((m) => opts.all
    ? !PSEUDO.has(m.fstype) && !RUNTIME_PREFIXES.some((p) => under(m.mountpoint, p)) && !isRuntime(m.mountpoint, kubeletDir)
    : normallyVisible(m, kubeletDir));
}

type RawMount = Pick<Mount, "device" | "mountpoint" | "fstype" | "runtime" | "aliases">;

function under(mountpoint: string, prefix: string): boolean {
  return mountpoint === prefix || mountpoint.startsWith(prefix === "/" ? "/" : prefix + "/");
}

/** Unfiltered mount paths, including binds and runtime mounts. Paths use the agent's root. */
export async function duMountPoints(root: string, procMounts: string): Promise<Set<string>> {
  const info = parseMountInfo(await readMountInfoText(root, procMounts));
  if (info.size) return new Set(info.keys());
  const table = parseMountTable(await readMountTable(root, procMounts));
  if (table.length || process.platform !== "darwin" || procMounts !== (root === "/" ? "/proc/mounts" : `${root}/proc/1/mounts`))
    return new Set(table.map((m) => m.mountpoint));
  const { stdout } = await promisify(execFile)("/sbin/mount").catch(() => ({ stdout: "" }));
  return new Set(stdout.split("\n").flatMap((line) => {
    const point = /^.*? on (.*) \([^()]*\)$/.exec(line)?.[1];
    if (!point) return [];
    if (root === "/") return [point];
    return under(point, root) ? [point.slice(root.length) || "/"] : [];
  }));
}

export function mountOf(points: ReadonlySet<string>, virtual: string): string {
  while (virtual !== "/" && !points.has(virtual)) virtual = path.posix.dirname(virtual);
  return virtual;
}

async function probeMount<T>(network: boolean, read: Promise<T>): Promise<T> {
  if (!network) return read;
  let deadline: NodeJS.Timeout | undefined;
  return Promise.race([read, new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error("timeout")), 3000).unref();
  })]).finally(() => clearTimeout(deadline));
}

const networkSizes = new Map<string, Promise<StatsFs>>();

function readMountSize(real: string, network: boolean): Promise<StatsFs> {
  if (!network) return fs.statfs(real);
  // A timeout does not cancel a kernel statfs. Share it until it finishes.
  let pending = networkSizes.get(real);
  if (!pending) {
    const read = fs.statfs(real).finally(() => { networkSizes.delete(real); });
    pending = probeMount(true, read);
    networkSizes.set(real, pending);
  }
  return pending;
}

/** Read the current mount identity only when there is a completed size to match against it. */
export async function withWalkedMount(root: string, mount: Mount, read: (p: string) => Promise<{ dev: number; ino: number; scanned_at: number; tot: { disk: number }; partial?: boolean } | undefined>): Promise<Mount> {
  if (mount.group || mount.unreachable || PSEUDO.has(mount.fstype)) return mount;
  const row = await read(mount.mountpoint).catch(() => undefined);
  if (!row || row.partial || !row.scanned_at || !row.dev) return mount;
  const stat = await probeMount(mount.network, fs.stat(path.join(root, mount.mountpoint))).catch(() => undefined);
  if (!stat || stat.dev !== row.dev || stat.ino !== row.ino) return mount;
  return { ...mount, walkedBytes: row.tot.disk, walkedAt: row.scanned_at, unaccountedBytes: Math.max(0, mount.used - row.tot.disk) };
}

function normallyVisible(m: RawMount, kubeletDir = ""): boolean {
  if (PSEUDO.has(m.fstype)) return false;
  if ((m.fstype === "tmpfs" || m.fstype === "shm") && !m.mountpoint.startsWith("/tmp") && m.mountpoint !== "/dev/shm") return false;
  return !HIDDEN_PREFIXES.some((p) => under(m.mountpoint, p)) && !isRuntime(m.mountpoint, kubeletDir);
}

function parseMountTable(text: string): RawMount[] {
  // Mounts stacked on one mount point: the table lists them in the order they were made, and the last one covers the others, so it is the one a path
  // shows. It is kept (at the place of the first), as `readMountRoots` does with mountinfo, so the device and the folder of a mount point come from one entry.
  const visible = new Map<string, RawMount>();
  const len = text.length;
  for (let start = 0; start < len; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const s1 = text.indexOf(" ", start);
    if (s1 > start && s1 < end) {
      const s2 = text.indexOf(" ", s1 + 1);
      if (s2 > s1 + 1 && s2 < end) {
        let s3 = text.indexOf(" ", s2 + 1);
        if (s3 < 0 || s3 > end) s3 = end;
        if (s3 > s2 + 1) {
          const mountpoint = unescapeMount(text.slice(s1 + 1, s2));
          visible.set(mountpoint, {
            device: unescapeMount(text.slice(start, s1)),
            mountpoint,
            fstype: text.slice(s2 + 1, s3),
          });
        }
      }
    }
    start = end + 1;
  }
  return [...visible.values()];
}

/** Keep only the mounts under `root` and rewrite their mount points relative to it (a container-view table to host paths). */
export function rebaseMountTable(text: string, root: string): string {
  if (root === "/") return text;
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    if (f.length < 3) continue;
    const mp = unescapeMount(f[1] as string);
    if (mp !== root && !mp.startsWith(root + "/")) continue;
    f[1] = (mp.slice(root.length) || "/").replace(/[\\ \t\n]/g, (c) => "\\" + c.charCodeAt(0).toString(8).padStart(3, "0"));
    out.push(f.join(" "));
  }
  return out.join("\n");
}

/**
 * Host mount table text with mount points as seen from the host. Reads `procMounts`; when the default
 * `<root>/proc/1/mounts` is unreadable (no permission), falls back to `<root>/proc/mounts` rebased to the host.
 * Returns "" when nothing is readable.
 */
export async function readMountTable(root: string, procMounts: string): Promise<string> {
  try {
    return await fs.readFile(procMounts, "utf8");
  } catch {
    if (root === "/" || procMounts !== `${root}/proc/1/mounts`) return "";
  }
  try {
    return rebaseMountTable(await fs.readFile(`${root}/proc/mounts`, "utf8"), root);
  } catch {
    return "";
  }
}

interface MountInfo extends RawMount {
  id: string;
  dev: string;
  fsroot: string;
}

function isMajorMinor(text: string, start: number, end: number): boolean {
  let colon = -1;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 58) {
      if (colon >= 0) return false;
      colon = i;
    } else if (c < 48 || c > 57) {
      return false;
    }
  }
  return colon > start && colon < end - 1;
}

/** The last mount at a path covers earlier entries. */
function parseMountInfo(text: string): Map<string, MountInfo> {
  const mounts = new Map<string, MountInfo>();
  const len = text.length;
  for (let start = 0; start < len; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const sep = text.indexOf(" - ", start);
    if (sep > start && sep < end) {
      const s1 = text.indexOf(" ", start);
      const s2 = s1 > start && s1 < sep ? text.indexOf(" ", s1 + 1) : -1;
      const s3 = s2 > s1 + 1 && s2 < sep ? text.indexOf(" ", s2 + 1) : -1;
      const s4 = s3 > s2 + 1 && s3 < sep ? text.indexOf(" ", s3 + 1) : -1;
      let s5 = s4 > s3 + 1 && s4 < sep ? text.indexOf(" ", s4 + 1) : -1;
      if (s5 < 0 || s5 > sep) s5 = sep;
      if (s4 > s3 + 1 && s5 > s4 + 1 && isMajorMinor(text, s2 + 1, s3)) {
        const afterStart = sep + 3;
        const a1 = text.indexOf(" ", afterStart);
        if (a1 > afterStart && a1 < end) {
          let a2 = text.indexOf(" ", a1 + 1);
          if (a2 < 0 || a2 > end) a2 = end;
          if (a2 > a1 + 1) {
            const mountpoint = unescapeMount(text.slice(s4 + 1, s5));
            mounts.set(mountpoint, {
              device: unescapeMount(text.slice(a1 + 1, a2)),
              mountpoint,
              fstype: text.slice(afterStart, a1),
              id: text.slice(start, s1),
              dev: text.slice(s2 + 1, s3),
              fsroot: unescapeMount(text.slice(s3 + 1, s4)),
            });
          }
        }
      }
    }
    start = end + 1;
  }
  return mounts;
}

/** Use filesystem coordinates to find the other paths of a bind-mounted folder. */
export async function scanAliases(root: string, procMounts: string): Promise<(virtual: string) => string[]> {
  return aliasesFor(parseMountInfo(await readMountInfoText(root, procMounts)));
}

function aliasesFor(table: Map<string, MountInfo>, backing = false) {
  const points = new Set(table.keys());
  const underRoot = (p: string, base: string) => base === "/" || under(p, base);
  const coordinate = (p: string, m: MountInfo) => path.posix.join(m.fsroot, path.posix.relative(m.mountpoint, p));
  const key = (m: MountInfo) => backing ? `${m.fstype}\0${m.device}\0${m.fstype === "btrfs" ? "" : m.dev}` : m.dev;
  const devices = new Map<string, MountInfo[]>();
  for (const m of table.values()) {
    const mounts = devices.get(key(m)) ?? [];
    mounts.push(m);
    devices.set(key(m), mounts);
  }
  return (virtual: string) => {
    const source = table.get(mountOf(points, virtual));
    if (!source) return [virtual];
    const at = coordinate(virtual, source);
    const aliases = [virtual];
    for (const m of devices.get(key(source)) ?? []) {
      if (m === source || !underRoot(at, m.fsroot)) continue;
      const alias = path.posix.join(m.mountpoint, path.posix.relative(m.fsroot, at));
      const visible = table.get(mountOf(points, alias));
      if ((backing || (visible && key(visible) === key(source) && coordinate(alias, visible) === at)) && !aliases.includes(alias)) aliases.push(alias);
    }
    return aliases;
  };
}

const SYSTEM_VOLUMES = [
  "/private/var/run/com.apple.security.cryptexd", "/private/var/vm",
  "/System/Volumes/VM", "/System/Volumes/Preboot", "/System/Volumes/Update",
  "/System/Volumes/xarts", "/System/Volumes/iSCPreboot", "/System/Volumes/Hardware",
];
type FillMount = RawMount & Partial<Pick<MountInfo, "id" | "dev" | "fsroot">>;

async function mountTableForFill(root: string, procMounts: string): Promise<FillMount[]> {
  const table = parseMountTable(await readMountTable(root, procMounts));
  if (table.length || process.platform !== "darwin" || procMounts !== (root === "/" ? "/proc/mounts" : `${root}/proc/1/mounts`)) return table;
  const { stdout } = await promisify(execFile)("/sbin/mount", [], { timeout: 5000 }).catch(() => ({ stdout: "" }));
  return stdout.split("\n").flatMap((line) => {
    const m = /^(.*?) on (.*) \(([^,)]+)[^)]*\)$/.exec(line);
    if (!m || (root !== "/" && !under(m[2]!, root))) return [];
    return [{ device: m[1]!, mountpoint: root === "/" ? m[2]! : m[2]!.slice(root.length) || "/", fstype: m[3]! }];
  });
}

export interface FillMountPolicy {
  mounts: FillMount[];
  sourcePaths(path: string): string[];
  eligible(path: string): boolean;
  identity(path: string): string | undefined;
  mountpoint(path: string): string | undefined;
  excludedMount(path: string): boolean;
  points: ReadonlySet<string>;
  refresh(): Promise<FillMountPolicy | undefined>;
  layout(root: string, automatic: boolean): string;
  sameSubvolumeMount(parent: string, child: string): boolean;
  boundary(path: string): boolean;
  device(path: string): number | undefined;
}

/** A mount snapshot for automatic scans. The table includes excluded mounts so a walk can avoid them before I/O. */
export async function fillMountPolicy(root: string, procMounts: string, kubeletPodsDir: string): Promise<FillMountPolicy> {
  const raw = await readMountInfoBuf(root, procMounts);
  return policyFromTable(root, procMounts, kubeletPodsDir, raw);
}

async function policyFromTable(root: string, procMounts: string, kubeletPodsDir: string, raw: Buffer): Promise<FillMountPolicy> {
  const text = raw.length ? raw.toString("utf8") : "";
  const info = parseMountInfo(text);
  const mounts = info.size ? [...info.values()] : await mountTableForFill(root, procMounts);
  const table = new Map<string, FillMount>();
  for (const m of mounts) table.set(m.mountpoint, m);
  const points = new Set(table.keys());
  let aliases: ((virtual: string) => string[]) | undefined;
  const pods = kubeletPodsDir.replace(/\/+$/, "");
  const runtime = (p: string) => isRuntime(p, pods) || !!runtimeParent(p, pods);
  const pathsOutsideRuntime = new Set<string>();
  const runtimeInfoMounts = new Set<FillMount>();
  for (const m of info.values()) {
    if (runtime(m.mountpoint)) runtimeInfoMounts.add(m);
    else pathsOutsideRuntime.add(m.dev);
  }
  const localStorage = (m: FillMount) => !PSEUDO.has(m.fstype) && !networkKind(m.fstype)
    && m.fstype !== "tmpfs" && m.fstype !== "shm" && isStorage(m);
  const allowed = (m: FillMount) => {
    if (!localStorage(m) || SYSTEM_VOLUMES.some((p) => under(m.mountpoint, p))) return false;
    const isRt = info.size ? runtimeInfoMounts.has(m) : runtime(m.mountpoint);
    if (isRt) return m.fsroot === "/" && !!m.dev && !pathsOutsideRuntime.has(m.dev);
    return !HIDDEN_PREFIXES.some((p) => under(m.mountpoint, p));
  };
  const eligibleMounts = new Set<FillMount>();
  for (const m of mounts) if (allowed(m)) eligibleMounts.add(m);
  const mount = (p: string) => table.get(mountOf(points, p));
  const excludedMountOf = (m: FillMount | undefined) => !!m && !eligibleMounts.has(m) && !(m.mountpoint === "/" && m.fstype === "overlay");
  const excludedMount = (p: string) => excludedMountOf(mount(p));
  const eligible = (p: string) => {
    const m = mount(p);
    if (excludedMountOf(m) || SYSTEM_VOLUMES.some((q) => under(p, q))) return false;
    if (runtime(p)) return !!m && runtime(m.mountpoint);
    return !HIDDEN_PREFIXES.some((q) => under(p, q));
  };
  const identity = (p: string) => {
    const m = mount(p);
    return m && JSON.stringify([m.id, m.dev, m.fsroot, m.mountpoint, m.device, m.fstype]);
  };
  const sameSubvolume = (parent: string, child: string) => {
    const m = mount(child);
    return m?.fstype === "btrfs" && m === mount(parent);
  };
  const boundary = (p: string) => points.has(p) || !eligible(p);
  const rejectedPath = (p: string) => runtime(p) || SYSTEM_VOLUMES.some((q) => under(p, q))
    || HIDDEN_PREFIXES.some((q) => under(p, q));
  const layoutCache = new Map<string, string>();
  /**
   * A mount below the scan root can change the walk only when the walk can reach it. An automatic walk never enters a
   * rejected path or a nested mount. A foreground walk never enters a nested mount on another device.
   */
  const computeLayout = (scanRoot: string, automatic: boolean): string => {
    const key = `${automatic ? "1" : "0"}\0${scanRoot}`;
    const cached = layoutCache.get(key);
    if (cached !== undefined) return cached;
    // Memoize per-ancestor reachability so thousands of pod mounts sharing
    // `/var/lib/kubelet/pods` resolve their shared ancestors once.
    const ancestorBlocked = new Map<string, boolean>();
    const isBlocked = (parent: string): boolean => {
      const hit = ancestorBlocked.get(parent);
      if (hit !== undefined) return hit;
      const up = path.posix.dirname(parent);
      let res = up !== scanRoot && under(up, scanRoot) ? isBlocked(up) : false;
      if (!res) {
        if (automatic) {
          res = boundary(parent);
        } else {
          const nested = table.get(parent);
          if (!nested || !nested.dev) res = false;
          else {
            const upMount = mount(up);
            res = !!upMount?.dev && nested.dev !== upMount.dev && !sameSubvolume(up, parent);
          }
        }
      }
      ancestorBlocked.set(parent, res);
      return res;
    };
    const matched: string[] = [];
    for (const p of points) {
      if (under(scanRoot, p)) {
        matched.push(p);
        continue;
      }
      if (!under(p, scanRoot)) continue;
      const m = table.get(p)!;
      if (!automatic && !eligibleMounts.has(m) && rejectedPath(p)) continue;
      const parent = path.posix.dirname(p);
      if (parent !== scanRoot && under(parent, scanRoot) && isBlocked(parent)) continue;
      matched.push(p);
    }
    matched.sort();
    const out = JSON.stringify(matched.map(identity));
    if (layoutCache.size < 64) layoutCache.set(key, out);
    return out;
  };
  const policy: FillMountPolicy = {
    mounts: [...eligibleMounts],
    sourcePaths: (p) => (aliases ??= aliasesFor(info, true))(p).slice(1),
    eligible,
    identity,
    mountpoint: (p: string) => mount(p)?.mountpoint,
    excludedMount,
    points,
    refresh: async (): Promise<FillMountPolicy | undefined> => {
      // Always read mountinfo again. Compare raw bytes before UTF-8 decoding
      // so unchanged tables avoid allocating and scanning a multi-MB string.
      const next = await readMountInfoBuf(root, procMounts);
      if (info.size && raw.length && raw.equals(next)) return policy;
      const current = await policyFromTable(root, procMounts, kubeletPodsDir, next);
      return current.points.size ? current : undefined;
    },
    layout: computeLayout,
    sameSubvolumeMount: sameSubvolume,
    boundary,
    device: (p: string) => {
      const expected = mount(p)?.dev;
      if (!expected) return;
      const [major, minor] = expected.split(":").map(BigInt) as [bigint, bigint];
      return Number(((major & 0xfffn) << 8n) | ((major & ~0xfffn) << 32n)
        | (minor & 0xffn) | ((minor & ~0xffn) << 12n));
    },
  };
  return policy;
}

/** Probe each component without following a symlink or entering an excluded mount. */
export async function fillDirectory(root: string, virtual: string, policy: FillMountPolicy): Promise<Stats | undefined> {
  if (!policy.eligible(virtual)) return;
  const parts = virtual.split("/").filter(Boolean);
  if (!virtual.startsWith("/") || parts.some((p) => p === "." || p === ".." || isReservedName(p))) return;
  let point = "";
  let stat: Stats | undefined;
  for (const part of parts.length ? parts : [""]) {
    point += "/" + part;
    if (policy.excludedMount(point)) return;
    try {
      stat = await fs.lstat(path.join(root, point));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw e;
    }
    if (!stat.isDirectory()) return;
  }
  return stat;
}

/** Convert Linux st_dev to the major and minor format in mountinfo. */
export function mountDevice(dev: bigint): string {
  return `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & 0xffffff00n)}`;
}

/** Read raw mountinfo bytes beside the mount table (falls back to rebased process mountinfo when host table is unavailable). */
async function readMountInfoBuf(root: string, procMounts: string): Promise<Buffer> {
  const info = procMounts.endsWith("/mounts") ? procMounts.slice(0, -"mounts".length) + "mountinfo" : "";
  if (!info) return Buffer.alloc(0);
  try {
    return await fs.readFile(info);
  } catch {
    if (root === "/" || procMounts !== `${root}/proc/1/mounts`) return Buffer.alloc(0);
  }
  try {
    return Buffer.from(rebaseMountInfo(await fs.readFile(`${root}/proc/self/mountinfo`, "utf8"), root), "utf8");
  } catch {
    return Buffer.alloc(0);
  }
}

/** Read mountinfo beside the mount table. Rebase the process namespace when the host table is unavailable. */
async function readMountInfoText(root: string, procMounts: string): Promise<string> {
  const raw = await readMountInfoBuf(root, procMounts);
  return raw.length ? raw.toString("utf8") : "";
}

/** Fields 4 (root) and 5 (mount point) of one /proc/<pid>/mountinfo line, unescaped. */
export function parseMountRoots(text: string): { mountpoint: string; fsroot: string }[] {
  const out: { mountpoint: string; fsroot: string }[] = [];
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    if (f.length < 6) continue;
    out.push({ fsroot: unescapeMount(f[3] as string), mountpoint: unescapeMount(f[4] as string) });
  }
  return out;
}

/**
 * The folder of its filesystem that each mount shows (mountinfo "root": "/" for a mount of the whole filesystem, "/repositories/x" for a bind mount of that
 * folder), by mount point, read next to the mount table `procMounts` (`.../mounts` has `.../mountinfo` beside it). Empty when it is not readable
 * (a test's own mount file): every root is then unknown. Where two mounts have one mount point (one over the other), the later one is the one that shows, as in `parseMounts`.
 */
export async function readMountRoots(root: string, procMounts: string): Promise<Map<string, string>> {
  const roots = new Map<string, string>();
  for (const m of parseMountRoots(await readMountInfoText(root, procMounts))) roots.set(m.mountpoint, m.fsroot);
  return roots;
}

/** Like `rebaseMountTable`, for mountinfo text. */
function rebaseMountInfo(text: string, root: string): string {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    if (f.length < 6) continue;
    const mp = unescapeMount(f[4] as string);
    if (mp !== root && !mp.startsWith(root + "/")) continue;
    f[4] = (mp.slice(root.length) || "/").replace(/[\\ \t\n]/g, (c) => "\\" + c.charCodeAt(0).toString(8).padStart(3, "0"));
    out.push(f.join(" "));
  }
  return out.join("\n");
}

export async function listMounts(root: string, procMounts: string, kubeletPodsDir = ""): Promise<Mount[]> {
  return mountSizes(root, parseMounts(await readMountTable(root, procMounts), { kubeletPodsDir }));
}

const PUBLIC_RUNTIME_PREFIXES = [
  "/var/lib/kubelet", "/var/lib/rancher", "/var/lib/containerd", "/opt/containerd", "/var/lib/docker",
  "/run/k3s", "/run/containerd", "/run/docker",
];

function isRuntime(mountpoint: string, kubeletDir: string): boolean {
  if (kubeletDir !== "" && under(mountpoint, kubeletDir)) return true;
  for (let i = 0; i < PUBLIC_RUNTIME_PREFIXES.length; i++) {
    if (under(mountpoint, PUBLIC_RUNTIME_PREFIXES[i]!)) return true;
  }
  if (mountpoint.includes("kubelet") && /\/(?:[^/]+-)?kubelet\/pods(?:\/|$)/.test(mountpoint)) return true;
  if (mountpoint.includes("/k3s/") && /\/k3s\/(?:agent\/)?(?:kubelet|containerd)(?:\/|$)/.test(mountpoint)) return true;
  return false;
}

const GROUP_SAMPLE_LIMIT = 64;
const CONTAINERD_GROUPS = new Set(["sandbox", "sandboxes", "image-volumes", "snapshots"]);

/** Find the shared folder above per-container or per-pod IDs. */
function runtimeParent(mountpoint: string, pods: string): string | undefined {
  if (pods && under(mountpoint, pods)) return pods;
  if (!mountpoint.includes("kubelet") && !mountpoint.includes("containerd")) return undefined;
  const parts = mountpoint.split("/");
  let containerd = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    containerd ||= part === "containerd" || part.startsWith("io.containerd.");
    if (part === "pods" && /^(?:.+-)?kubelet$/.test(parts[i - 1] ?? "")) return parts.slice(0, i + 1).join("/");
    if (part === "io.containerd.runtime.v2.task") return parts.slice(0, i + 2).join("/");
    if (containerd && CONTAINERD_GROUPS.has(part)) {
      return parts.slice(0, i + 1).join("/");
    }
  }
}

function isStorage(m: RawMount): boolean {
  return networkKind(m.fstype) !== null || m.device.startsWith("/dev/")
    || /^(ext[234]|xfs|btrfs|zfs|apfs|hfsplus|bcachefs)$/.test(m.fstype);
}

/** Select the mounts for the public route before probing sizes. Without mountinfo, keep each eligible mount. */
export async function listPublicMounts(root: string, procMounts: string, opts: {
  all: boolean;
  history?: boolean;
  kubeletPodsDir: string;
  include?: (mountpoint: string) => boolean;
}): Promise<Mount[]> {
  const info = parseMountInfo(await readMountInfoText(root, procMounts));
  const mounts: (MountInfo | RawMount)[] = info.size
    ? [...info.values()]
    : parseMountTable(await readMountTable(root, procMounts));
  if (opts.history && !mounts.length) throw new Error("mount table unavailable");
  const pods = opts.kubeletPodsDir.replace(/\/+$/, "");
  const kubeletDir = pods.endsWith("/pods") ? pods.slice(0, -"/pods".length) || pods : pods;
  const selected: RawMount[] = [];
  const indices = new Map<string, { index: number; whole: boolean }>();
  const groups = new Map<string, { parent: string; members: RawMount[] }>();
  for (const m of mounts) {
    const { mountpoint, device, fstype } = m;
    if (opts.include && !opts.include(mountpoint)) continue;
    const parent = opts.all ? runtimeParent(mountpoint, pods) : undefined;
    const runtime = parent !== undefined || isRuntime(mountpoint, kubeletDir);
    const row: RawMount = { device, mountpoint, fstype, ...(runtime ? { runtime: true } : {}) };
    const groupable = runtime && (PSEUDO.has(fstype) || fstype === "tmpfs" || fstype === "shm" || (parent && !isStorage(row)));
    if (opts.history) {
      if (groupable || PSEUDO.has(fstype) || (fstype === "tmpfs" && !normallyVisible(m))) continue;
    } else if (runtime ? !opts.all : !normallyVisible(m)) continue;
    if (groupable) {
      const folder = parent ?? (kubeletDir && under(mountpoint, kubeletDir) ? kubeletDir
        : PUBLIC_RUNTIME_PREFIXES.find((p) => under(mountpoint, p)) ?? path.posix.dirname(mountpoint));
      if (!opts.include || opts.include(folder)) {
        const key = JSON.stringify([fstype, folder]);
        const existing = groups.get(key);
        if (existing) existing.members.push(row);
        else groups.set(key, { parent: folder, members: [row] });
        continue;
      }
    }
    if (!("dev" in m) && (!opts.history || fstype === "tmpfs")) {
      selected.push(row);
      continue;
    }
    const key = "dev" in m
      ? networkKind(fstype) ? JSON.stringify([m.dev, fstype, device]) : m.dev
      : JSON.stringify([fstype, device]);
    const whole = "fsroot" in m && m.fsroot === "/";
    const previous = indices.get(key);
    if (!previous) {
      indices.set(key, { index: selected.length, whole });
      selected.push(row);
    } else {
      const old = selected[previous.index]!;
      const replace = !previous.whole && (whole || mountpoint.length < old.mountpoint.length);
      if (opts.history) {
        const alias = replace ? old : row;
        const aliases = old.aliases ?? [];
        aliases.push({ mountpoint: alias.mountpoint, device: alias.device });
        (replace ? row : old).aliases = aliases;
      }
      if (replace) {
        selected[previous.index] = row;
        previous.whole = whole;
      }
    }
  }
  const folded: Mount[] = [];
  for (const { parent, members } of groups.values()) {
    const [first] = members;
    if (members.length === 1) {
      selected.push(first!);
      continue;
    }
    members.sort((a, b) => (a.mountpoint > b.mountpoint ? 1 : a.mountpoint < b.mountpoint ? -1 : 0));
    const group: Mount = {
      device: first!.fstype, mountpoint: parent, fstype: first!.fstype, network: false,
      total: 0, free: 0, used: 0, runtime: true, group: true, count: members.length,
      ...(members.length > GROUP_SAMPLE_LIMIT ? { sampled: true } : {}),
    };
    for (const m of members.slice(0, GROUP_SAMPLE_LIMIT)) {
      const size = await mountSize(root, m);
      if (!size) continue;
      group.total += size.total;
      group.free += size.free;
      group.used += size.used;
    }
    folded.push(group);
  }
  const sized = await mountSizes(root, selected, opts.history);
  if (!folded.length) return sized;
  return sized.concat(folded).sort((a, b) => a.mountpoint.localeCompare(b.mountpoint)
    || a.fstype.localeCompare(b.fstype) || Number(!!a.group) - Number(!!b.group));
}

async function mountSizes(root: string, mounts: RawMount[], history = false): Promise<Mount[]> {
  const size = (m: RawMount) => mountSize(root, m, history);
  const res: (Mount | undefined)[] = [];
  if (history) {
    // Read local capacity first. Network timeouts then run together, so they do not add up.
    const local = mounts.filter((m) => !networkKind(m.fstype));
    const network = mounts.filter((m) => networkKind(m.fstype));
    res.push(...await Promise.all(local.map(size)));
    res.push(...await Promise.all(network.map(size)));
  } else {
    for (const m of mounts) res.push(await size(m));
  }
  return res.filter((m) => m !== undefined).sort((a, b) => a.mountpoint.localeCompare(b.mountpoint));
}

async function mountSize(root: string, m: RawMount, history = false): Promise<Mount | undefined> {
  const kind = networkKind(m.fstype);
  const label = kind ? { network: true, netKind: kind } : { network: false };
  const { runtime, ...fields } = m;
  const marker = runtime ? { runtime } : {};
  try {
    const real = path.join(root, m.mountpoint);
    // A dead NFS/SMB server can hang statfs for minutes; show the mount as unreachable instead of blocking the list.
    const s = await readMountSize(real, !!kind);
    const total = s.blocks * s.bsize;
    return { ...fields, ...label, total, free: s.bavail * s.bsize, used: total - s.bfree * s.bsize, ...marker };
  } catch (e) {
    // Keep unreadable mounts in history and timed-out network mounts in the public list.
    if (history || (kind && (e as Error).message === "timeout")) return { ...fields, ...label, total: 0, free: 0, used: 0, unreachable: true, ...marker };
  }
}

function isExcludedEntry(mountPath: string, fsType: string, kubeletDir: string): boolean {
  if (PSEUDO.has(fsType)) return true;
  for (let i = 0; i < HIDDEN_PREFIXES.length; i++) {
    const p = HIDDEN_PREFIXES[i]!;
    if (mountPath === p || mountPath.startsWith(p + "/")) return true;
  }
  return isRuntime(mountPath, kubeletDir);
}

export interface WatchMountSnapshot {
  unchanged: boolean;
  visibleKey: string;
  rawCount: number;
  all: Mount[];
  excluded: number;
  roots: Map<string, string>;
  identities: Map<string, string>;
}

/**
 * Single-read mount table snapshot for FanWatch startup and reconciliation.
 * Reads `mountinfo` once when available (falling back to a single `mounts` read
 * when `mountinfo` is absent) instead of reading `/proc` three separate times.
 * When `prevVisibleKey` matches the visible mount set (only excluded runtime
 * mounts changed), skips `statfs()` probes entirely.
 */
export async function readWatchMountSnapshot(
  root: string,
  procMounts: string,
  kubeletPodsDir = "",
  prevVisibleKey?: string,
): Promise<WatchMountSnapshot> {
  const kubeletDir = kubeletBase(kubeletPodsDir);
  const infoText = await readMountInfoText(root, procMounts);
  const rawVisible: RawMount[] = [];
  const roots = new Map<string, string>();
  const identities = new Map<string, string>();
  let excluded = 0;
  if (infoText) {
    type DeferredMountInfo = {
      mountpoint: string;
      fstype: string;
      lineStart: number;
      s1: number;
      s2: number;
      s3: number;
      s4: number;
      a1: number;
      a2: number;
    };
    const visible = new Map<string, DeferredMountInfo | null>();
    const len = infoText.length;
    for (let start = 0; start < len; ) {
      let end = infoText.indexOf("\n", start);
      if (end < 0) end = len;
      const sep = infoText.indexOf(" - ", start);
      if (sep > start && sep < end) {
        const s1 = infoText.indexOf(" ", start);
        const s2 = s1 > start && s1 < sep ? infoText.indexOf(" ", s1 + 1) : -1;
        const s3 = s2 > s1 + 1 && s2 < sep ? infoText.indexOf(" ", s2 + 1) : -1;
        const s4 = s3 > s2 + 1 && s3 < sep ? infoText.indexOf(" ", s3 + 1) : -1;
        let s5 = s4 > s3 + 1 && s4 < sep ? infoText.indexOf(" ", s4 + 1) : -1;
        if (s5 < 0 || s5 > sep) s5 = sep;
        if (s4 > s3 + 1 && s5 > s4 + 1 && isMajorMinor(infoText, s2 + 1, s3)) {
          const afterStart = sep + 3;
          const a1 = infoText.indexOf(" ", afterStart);
          if (a1 > afterStart && a1 < end) {
            let a2 = infoText.indexOf(" ", a1 + 1);
            if (a2 < 0 || a2 > end) a2 = end;
            if (a2 > a1 + 1) {
              const mountpoint = unescapeMount(infoText.slice(s4 + 1, s5));
              const fstype = infoText.slice(afterStart, a1);
              if (isExcludedEntry(mountpoint, fstype, kubeletDir)) {
                excluded++;
                // Preserve stacked mount shadowing: an excluded mount over a visible one hides the earlier entry.
                if (visible.has(mountpoint)) visible.set(mountpoint, null);
              } else if ((fstype === "tmpfs" || fstype === "shm") && !mountpoint.startsWith("/tmp") && mountpoint !== "/dev/shm") {
                if (visible.has(mountpoint)) visible.set(mountpoint, null);
              } else {
                visible.set(mountpoint, { mountpoint, fstype, lineStart: start, s1, s2, s3, s4, a1, a2 });
              }
            }
          }
        }
      }
      start = end + 1;
    }
    for (const d of visible.values()) {
      if (!d) continue;
      const m: MountInfo = {
        device: unescapeMount(infoText.slice(d.a1 + 1, d.a2)),
        mountpoint: d.mountpoint,
        fstype: d.fstype,
        id: infoText.slice(d.lineStart, d.s1),
        dev: infoText.slice(d.s2 + 1, d.s3),
        fsroot: unescapeMount(infoText.slice(d.s3 + 1, d.s4)),
      };
      rawVisible.push(m);
      roots.set(m.mountpoint, m.fsroot);
      identities.set(m.mountpoint, `${m.id}\0${m.dev}`);
    }
  } else {
    const tableText = await readMountTable(root, procMounts);
    const visible = new Map<string, RawMount>();
    const len = tableText.length;
    for (let start = 0; start < len; ) {
      let end = tableText.indexOf("\n", start);
      if (end < 0) end = len;
      const s1 = tableText.indexOf(" ", start);
      if (s1 > start && s1 < end) {
        const s2 = tableText.indexOf(" ", s1 + 1);
        if (s2 > s1 + 1 && s2 < end) {
          let s3 = tableText.indexOf(" ", s2 + 1);
          if (s3 < 0 || s3 > end) s3 = end;
          if (s3 > s2 + 1) {
            const mountpoint = unescapeMount(tableText.slice(s1 + 1, s2));
            const fstype = tableText.slice(s2 + 1, s3);
            if (isExcludedEntry(mountpoint, fstype, kubeletDir)) excluded++;
            visible.set(mountpoint, {
              device: unescapeMount(tableText.slice(start, s1)),
              mountpoint,
              fstype,
            });
          }
        }
      }
      start = end + 1;
    }
    for (const m of visible.values()) {
      if (normallyVisible(m, kubeletDir)) rawVisible.push(m);
    }
  }
  const visibleKey = rawVisible
    .map((m) => `${m.mountpoint}\0${m.device}\0${m.fstype}\0${roots.get(m.mountpoint) ?? ""}\0${identities.get(m.mountpoint) ?? ""}`)
    .sort()
    .join("\n");
  if (prevVisibleKey !== undefined && visibleKey === prevVisibleKey) {
    return { unchanged: true, visibleKey, rawCount: rawVisible.length, all: [], excluded, roots, identities };
  }
  const all = await mountSizes(root, rawVisible);
  return { unchanged: false, visibleKey, rawCount: rawVisible.length, all, excluded, roots, identities };
}

/** Count mount-table entries excluded because they are virtual or deliberately hidden runtime filesystems. */
export async function countMountExclusions(root: string, procMounts: string, kubeletPodsDir = ""): Promise<number> {
  const text = await readMountTable(root, procMounts);
  const kubeletDir = kubeletBase(kubeletPodsDir);
  let count = 0;
  const len = text.length;
  for (let start = 0; start < len; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const s1 = text.indexOf(" ", start);
    if (s1 > start && s1 < end) {
      const s2 = text.indexOf(" ", s1 + 1);
      if (s2 > s1 + 1 && s2 < end) {
        let s3 = text.indexOf(" ", s2 + 1);
        if (s3 < 0 || s3 > end) s3 = end;
        if (s3 > s2 + 1) {
          const mountPath = unescapeMount(text.slice(s1 + 1, s2));
          const fsType = text.slice(s2 + 1, s3);
          if (isExcludedEntry(mountPath, fsType, kubeletDir)) count++;
        }
      }
    }
    start = end + 1;
  }
  return count;
}
