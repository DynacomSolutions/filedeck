// Writes agent/tests/golden/groups-contract.json: the cases of the Rust group engine (input) with the answer of the TypeScript
// engine (server/src/group-engine.ts) for each of them. Run from the repository root: node agent/tests/golden/make-groups-contract.mts
import { writeFileSync } from "node:fs";
import { groupStorage, type StoredGroupSize } from "../../../server/src/group-engine.ts";
import type { GroupMount } from "../../../server/src/group-mounts.ts";
import { parseGroupRules } from "../../../server/src/group-rules.ts";

const root = { id: 1, mountpoint: "/", root: "/", device: "/dev/disk1", dev: "8:1", fsKey: "fs1", fstype: "ext4",
  drives: [{ name: "disk", model: "Drive" }], metricDevice: "sda1" };
const bind = { ...root, id: 2, mountpoint: "/copy", root: "/data" };
const mount2 = { ...root, id: 3, mountpoint: "/second", dev: "8:2", fsKey: "fs2", device: "/dev/disk2", metricDevice: "sdb" };
const rule = (name: string, paths: string[], exclude?: string[], labels?: Record<string, string>) => ({ name, paths, exclude, labels });
const sample = (bytes: number, fields: Partial<StoredGroupSize> = {}): StoredGroupSize =>
  ({ bytes, dev: 2049, scannedAt: 100, stale: false, errors: 0, files: 100, links: 0, linkChecked: 100, ...fields });

// The Mac: the system volume and the data volume are two mounts of one APFS container, so one file system on one drive.
const drive = [{ name: "disk0", model: "APPLE SSD AP0512Z" }];
const macSystem = { id: 1, mountpoint: "/", root: "/", device: "/dev/disk3s1s1", dev: "/dev/disk3s1s1", fsKey: "apfs:disk3",
  fstype: "apfs", drives: drive, metricDevice: "disk3s1s1" };
const macData = { ...macSystem, id: 2, mountpoint: "/System/Volumes/Data", device: "/dev/disk3s5", dev: "/dev/disk3s5", metricDevice: "disk3s5" };
const macUsb = { id: 3, mountpoint: "/Volumes/T7", root: "/", device: "/dev/disk9s1", dev: "/dev/disk9s1", fsKey: "exfat:/dev/disk9s1",
  fstype: "exfat", drives: [{ name: "disk9", model: "Samsung T7" }], metricDevice: "disk9s1" };

interface Case {
  name: string;
  mounts: GroupMount[];
  rules: ReturnType<typeof rule>[];
  rows: Record<string, StoredGroupSize>;
  used: number;
  capacity: number;
  /** the device of a path, by the device of its mount; the default is 2049 */
  deviceByMount?: Record<string, number>;
  statDevices?: Record<string, number | null>;
  /** the space of a mount point, when it is not `used` and `capacity` */
  spaces?: Record<string, { used: number; capacity: number } | null>;
}

const cases: Case[] = [
  { name: "longest prefix wins across nested rules and exclusions", mounts: [root], used: 1000, capacity: 4000,
    rules: [rule("A", ["/data", "/data/archive"], ["/data/tmp"]), rule("B", ["/data/archive/keep"]), rule("C", ["/database"])],
    rows: { "/data": sample(600), "/data/archive": sample(200), "/data/archive/keep": sample(50, { scannedAt: 50, stale: true }),
      "/data/tmp": sample(40, { scannedAt: 70 }), "/database": sample(20) } },
  { name: "a missing boundary keeps the ambiguous parent in the remainder", mounts: [root], used: 1000, capacity: 4000,
    rules: [rule("A", ["/data"], ["/data/missing"]), rule("B", ["/data/keep"])],
    rows: { "/data": sample(600), "/data/keep": sample(50, { scannedAt: 49 }) } },
  { name: "deleted rules and exclusions deduct zero", mounts: [{ ...root, fstype: "btrfs" }], used: 700, capacity: 4000,
    rules: [rule("Root", ["/"], ["/tmp/job"]), rule("Gone", ["/gone"])],
    rows: { "/": sample(500, { dev: 81920 }), "/gone": sample(100, { dev: 81920 }) },
    statDevices: { "/": 81920, "/gone": null, "/tmp/job": null } },
  { name: "a bind boundary scanned after its parent makes the derived total stale", mounts: [root, bind], used: 1000, capacity: 4000,
    rules: [rule("Root", ["/"]), rule("Data", ["/data"])],
    rows: { "/": sample(900), "/data": sample(100), "/copy": sample(100, { scannedAt: 101 }) } },
  { name: "bind roots read once and their duplicate capacity is removed", mounts: [root, bind], used: 1000, capacity: 4000,
    rules: [rule("Root", ["/"]), rule("Data", ["/data", "/copy"])],
    rows: { "/": sample(900), "/data": sample(300), "/copy": sample(300) } },
  { name: "a same-device bind target is deducted even when an overmount hides its source",
    mounts: [root, { ...mount2, mountpoint: "/hidden" }, { ...bind, mountpoint: "/srv/b", root: "/hidden/b" }], used: 1000, capacity: 4000,
    rules: [rule("A", ["/"])], deviceByMount: { "8:2": 2050 },
    rows: { "/": sample(900), "/hidden": sample(100, { dev: 2050 }), "/srv/b": sample(300) } },
  { name: "a btrfs row is checked against the stat device", mounts: [{ ...root, fstype: "btrfs", dev: "8:2" }], used: 1000, capacity: 4000,
    rules: [rule("A", ["/data"])], rows: { "/data": sample(400, { dev: 81920 }) }, statDevices: { "/data": 81920 } },
  { name: "separate btrfs subvolume rows stay separate", mounts: [{ ...root, fstype: "btrfs" },
      { ...root, fstype: "btrfs", id: 2, root: "/snapshot", mountpoint: "/subvolume" }], used: 1000, capacity: 4000,
    rules: [rule("A", ["/"])], rows: { "/": sample(400, { dev: 81920 }), "/subvolume": sample(100, { dev: 81921 }) },
    statDevices: { "/": 81920, "/subvolume": 81921 } },
  { name: "a bind mounted after the scan does not invalidate its parent", mounts: [root, bind], used: 1000, capacity: 4000,
    rules: [rule("Root", ["/"])], rows: { "/": sample(900) } },
  { name: "the canonical request wins over its bind alias", mounts: [root, bind], used: 1000, capacity: 4000,
    rules: [rule("Canonical", ["/data"]), rule("Copy", ["/copy"])], rows: { "/data": sample(300), "/copy": sample(300) } },
  { name: "distinct file systems on one drive combine", mounts: [root, mount2], used: 1000, capacity: 4000,
    rules: [rule("Data", ["/"])], rows: { "/": sample(300), "/second": sample(250, { dev: 2050 }) }, deviceByMount: { "8:2": 2050 } },
  { name: "overage is kept and a row from a replaced device is refused", mounts: [root], used: 1000, capacity: 4000,
    rules: [rule("A", ["/a"]), rule("B", ["/b"])], rows: { "/a": sample(1200, { links: 15 }), "/b": sample(50, { dev: 99999 }) } },
  { name: "two drives, labels and an unreadable mount", mounts: [root, { ...mount2, fsKey: "fs3", drives: [{ name: "other", model: null }] }],
    used: 1000, capacity: 4000, rules: [rule("A", ["/a"], [], { container: "a" }), rule("B", ["/second/b"])],
    rows: { "/a": sample(100, { errors: 2, files: 90 }), "/second/b": sample(30, { dev: 2050 }) }, deviceByMount: { "8:2": 2050 },
    spaces: { "/second": null } },
  { name: "mac: system and data volume share one container and one drive", mounts: [macSystem, macData, macUsb], used: 419_134_468_096,
    capacity: 494_384_795_648, deviceByMount: { "/dev/disk3s1s1": 16777232, "/dev/disk3s5": 16777233, "/dev/disk9s1": 16777300 },
    rules: [rule("Operating system", ["/System", "/usr", "/bin", "/sbin"], ["/System/Volumes"]), rule("Apps", ["/Applications"]),
      rule("Thomas home", ["/Users/thomas"]), rule("Library", ["/Library"])],
    statDevices: { "/System": 16777232, "/usr": 16777232, "/bin": 16777232, "/sbin": 16777232, "/System/Volumes": 16777232,
      "/Applications": 16777233, "/Users/thomas": 16777233, "/Library": 16777233 },
    rows: { "/System": sample(11_000_000_000, { dev: 16777232 }), "/usr": sample(500_000_000, { dev: 16777232 }),
      "/bin": sample(3_000_000, { dev: 16777232 }), "/sbin": sample(2_000_000, { dev: 16777232 }),
      "/System/Volumes": sample(1000, { dev: 16777232 }),
      "/Applications": sample(60_000_000_000, { dev: 16777233 }), "/Users/thomas": sample(250_000_000_000, { dev: 16777233, links: 30, linkChecked: 200 }),
      "/Library": sample(9_000_000_000, { dev: 16777233, scannedAt: 40, stale: true }) } },
];

const out = [];
for (const c of cases) {
  const rules = parseGroupRules(JSON.stringify({ local: c.rules }), "local");
  const byLength = [...c.mounts].sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  const drives = await groupStorage(c.mounts, rules, (p) => Promise.resolve(c.rows[p] ?? null),
    (mountpoint) => Promise.resolve(c.spaces && mountpoint in c.spaces ? c.spaces[mountpoint] ?? null : { used: c.used, capacity: c.capacity }),
    () => true,
    async (p) => {
      if (c.statDevices && p in c.statDevices) return c.statDevices[p] ?? null;
      const dev = byLength.find((m) => m.mountpoint === "/" || p === m.mountpoint || p.startsWith(m.mountpoint + "/"))?.dev ?? "";
      return c.deviceByMount?.[dev] ?? 2049;
    });
  out.push({ name: c.name, input: { mounts: c.mounts, rules, rows: c.rows, used: c.used, capacity: c.capacity,
    deviceByMount: c.deviceByMount ?? {}, statDevices: c.statDevices ?? {}, spaces: c.spaces ?? {} }, expected: drives });
}
writeFileSync(new URL("./groups-contract.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(`wrote ${out.length} cases`);
