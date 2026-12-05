import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { contractTest } from "./agent-under-test.ts";
import { getJson, withAgent } from "./fs-fixture.ts";

// The HTTP form of test/mounts.test.ts. The mount table is read from FILEDECK_PROC_MOUNTS, so a test controls what the agent sees.
// A mount point must exist under the root, because the agent reads its size there.
const folders = (root: string, ...points: string[]) => {
  for (const p of points) fs.mkdirSync(path.join(root, p), { recursive: true });
};

/** run with a table file; `table` gets the root, so a test can name real folders */
async function withTable(table: string, points: string[], env: Record<string, string>, fn: (mounts: any[], root: string) => Promise<void> | void) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-mounts-table-")));
  const file = path.join(dir, "mounts");
  fs.writeFileSync(file, table);
  try {
    await withAgent({ setup: (root) => folders(root, ...points), prefix: "fd-mounts-", env: { FILEDECK_PROC_MOUNTS: file, ...env } }, async (app, root) => {
      const r = await getJson(app, "/api/mounts");
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body), ["mounts"]);
      await fn(r.body.mounts, root);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

contractTest("mountinfo collapses 40 project binds, keeps remotes and includes runtime mounts on request", async () => {
  const fixtures = [
    ["259:1", "/", "/", "ext4", "/dev/root"],
    ...Array.from({ length: 40 }, (_, i) =>
      ["259:2", `/repositories/org-${i}`, `/srv/projects/.worktrees/org-${i}/.base`, "xfs", "/dev/projects"]),
    ["259:2", "/repositories", "/short", "xfs", "/dev/projects"],
    ["259:2", "/", "/srv/projects", "xfs", "/dev/nvme0n1p2"],
    ["259:2", "/pod", "/srv/k3s/kubelet/pods/a/volumes/x", "xfs", "/dev/projects"],
    ["259:3", "/subdir", "/hand-off/long", "ext4", "/dev/root"],
    ["259:3", "/file", "/hand-off", "ext4", "/dev/root"],
    ["259:3", "/other", "/keep-tie", "ext4", "/dev/root"],
    ["259:3", "/", "/var/lib/docker/data", "ext4", "/dev/root"],
    ["259:4", "/only", "/one", "ext4", "/dev/root"],
    ["0:31", "/", "/remotes/a", "fuse.sshfs", "user@a:/"],
    ["0:31", "/", "/remotes/b", "fuse.sshfs", "user@b:/"],
    ["0:31", "/subdir", "/remotes/bind-a", "fuse.sshfs", "user@a:/"],
    ["0:32", "/", "/remotes/nfs-a", "nfs4", "nas:/one"],
    ["0:32", "/", "/remotes/nfs-b", "nfs4", "nas:/two"],
    ["0:33", "/", "/srv/k3s/kubelet/pods/a/volumes/secret", "tmpfs", "tmpfs"],
    ["0:34", "/", "/var/lib/kubelet/pods/b/volumes/secret", "tmpfs", "tmpfs"],
    ["0:35", "/", "/custom/runtime/plugins/x", "tmpfs", "tmpfs"],
    ["8:20", "/", "/var/lib/rancher/k3s/agent/containerd", "ext4", "/dev/images"],
    ["8:20", "/snapshots", "/var/lib/containerd/snapshots", "ext4", "/dev/images"],
  ];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fd-mountinfo-contract-"));
  try {
    const table = path.join(tmp, "mounts");
    fs.writeFileSync(table, fixtures.map(([, , mount, type, device]) => `${device} ${mount} ${type} rw 0 0\n`).join(""));
    fs.writeFileSync(path.join(tmp, "mountinfo"), fixtures.map(([id, root, mount, type, device], i) =>
      `${100 + i} 1 ${id} ${root} ${mount} rw,relatime shared:2 - ${type} ${device} rw\n`).join(""));
    await withAgent({
      env: { FILEDECK_PROC_MOUNTS: table, FILEDECK_KUBELET_PODS_DIR: "/custom/runtime/pods" },
      setup: (root) => folders(root, ...fixtures.map((m) => m[2]!)),
    }, async (app) => {
      const expected = ["/", "/hand-off", "/one", "/remotes/a", "/remotes/b", "/remotes/nfs-a", "/remotes/nfs-b", "/srv/projects"];
      for (const suffix of ["", "?all=0", "?all=true"]) {
        const r = await getJson(app, "/api/mounts" + suffix);
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.mounts.map((m: { mountpoint: string }) => m.mountpoint), expected);
        assert.ok(r.body.mounts.every((m: object) => !("runtime" in m)));
      }

      const all = await getJson(app, "/api/mounts?all=1");
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.mounts.filter((m: { runtime?: boolean }) => m.runtime).map((m: { mountpoint: string }) => m.mountpoint), [
        "/custom/runtime/plugins/x",
        "/srv/k3s/kubelet/pods/a/volumes/secret",
        "/var/lib/docker/data",
        "/var/lib/kubelet/pods/b/volumes/secret",
        "/var/lib/rancher/k3s/agent/containerd",
      ]);
      assert.deepEqual(all.body.mounts.filter((m: { runtime?: boolean }) => !m.runtime).map((m: { mountpoint: string }) => m.mountpoint), expected.filter((m) => m !== "/hand-off"));
      assert.equal(all.body.mounts.find((m: { mountpoint: string }) => m.mountpoint === "/var/lib/rancher/k3s/agent/containerd").device, "/dev/images");
      assert.ok(all.body.mounts.every((m: object) => !("group" in m)));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

contractTest("all mounts group 1000 pod mounts by type and parent, with a bounded ordered sample", async (t) => {
  const pods = "/custom/runtime/pods";
  const sandbox = "/run/containerd/io.containerd.grpc.v1.cri/sandboxes";
  const tasks = "/run/k3s/containerd/io.containerd.runtime.v2.task/k8s.io";
  const snapshots = "/storage/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots";
  const volumes = "/var/lib/containerd/image-volumes";
  const podPoints = Array.from({ length: 1000 }, (_, i) =>
    `${pods}/${String(i).padStart(4, "0")}/volumes/secret`);
  const fixtures = [
    ...podPoints.map((point) => [point, "tmpfs", "tmpfs"]),
    ...[1, 2].flatMap((i) => [
      [`${pods}/${i}/proc`, "proc", "proc"],
      [`${sandbox}/${i}/shm`, "tmpfs", "shm"],
      [`${tasks}/${i}/rootfs`, "overlay", "overlay"],
      [`${snapshots}/${i}/fs`, "overlay", "overlay"],
      [`${volumes}/${i}/root`, "virtfs", "none"],
    ]),
    [`${sandbox}/3/netns`, "nsfs", "nsfs"],
    [`${volumes}/disk`, "xfs", "/dev/disk"],
    [`${pods}/0042/remote`, "nfs4", "nas:/share"],
    ["/", "ext4", "/dev/root"],
  ];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fd-mountinfo-groups-"));
  try {
    const table = path.join(tmp, "mounts");
    // Reverse the input. Omit the first mount's directory so only 63 sampled probes succeed.
    fs.writeFileSync(table, fixtures.map(([mount, type, device]) => `${device} ${mount} ${type} rw 0 0\n`).join(""));
    fs.writeFileSync(path.join(tmp, "mountinfo"), [...fixtures].reverse().map(([mount, type, device], i) =>
      `${100 + i} 1 0:${i + 1} / ${mount} rw - ${type} ${device} rw\n`).join(""));
    await withAgent({
      env: { FILEDECK_PROC_MOUNTS: table, FILEDECK_KUBELET_PODS_DIR: pods },
      setup: (root) => folders(root, ...fixtures.slice(1).map(([mount]) => mount!)),
    }, async (app) => {
      const start = performance.now();
      const all = await getJson(app, "/api/mounts?all=1");
      const ms = performance.now() - start;
      t.diagnostic(`1000 pod mounts took ${ms.toFixed(1)} ms`);
      assert.ok(ms < 2000, `all=1 took ${ms} ms`);
      assert.equal(all.status, 200);
      type Mount = { mountpoint: string; fstype: string; device: string; total: number; used: number; free: number;
        network: boolean; runtime?: true; group?: true; count?: number; sampled?: true };
      const rows: Mount[] = all.body.mounts;
      const groups = rows.filter((m) => m.group);
      assert.deepEqual(groups.map(({ mountpoint, fstype, count, sampled }) => [mountpoint, fstype, count, sampled]), [
        [pods, "proc", 2, undefined],
        [pods, "tmpfs", 1000, true],
        [sandbox, "tmpfs", 2, undefined],
        [tasks, "overlay", 2, undefined],
        [snapshots, "overlay", 2, undefined],
        [volumes, "virtfs", 2, undefined],
      ]);
      const rootMount = rows.find((m) => m.mountpoint === "/")!;
      for (const group of groups) {
        assert.equal(group.total, rootMount.total * (group.sampled ? 63 : 2));
        assert.ok(group.free > 0 && group.free <= group.total);
        assert.ok(group.used >= 0 && group.used <= group.total);
        assert.equal(group.device, group.fstype);
        assert.equal(group.runtime, true);
        assert.equal(group.network, false);
        assert.ok(!("walkedBytes" in group));
      }
      assert.deepEqual(rows.filter((m) => m.runtime && !m.group).map((m) => [m.mountpoint, m.device, m.network]), [
        [`${pods}/0042/remote`, "nas:/share", true],
        [`${sandbox}/3/netns`, "nsfs", false],
        [`${volumes}/disk`, "/dev/disk", false],
      ]);
      const defaultResponse = await getJson(app, "/api/mounts");
      assert.equal(defaultResponse.status, 200);
      assert.deepEqual(defaultResponse.body.mounts.map((m: Mount) => m.mountpoint), ["/"]);
      assert.ok(defaultResponse.body.mounts.every((m: object) =>
        ["runtime", "group", "count", "sampled"].every((key) => !(key in m))));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const hostTable = "/dev/nvme0n1p2 / ext4 rw 0 0\n/dev/nvme0n1p3 /home ext4 rw 0 0\nproc /proc proc rw 0 0\n";

contractTest("a host table lists its real mounts, with sizes, sorted by mount point", () =>
  withTable(hostTable, ["home", "proc"], {}, (mounts) => {
    assert.deepEqual(mounts.map((m) => m.mountpoint), ["/", "/home"]);
    const [slash] = mounts;
    assert.deepEqual(Object.keys(slash).slice(0, 4), ["device", "mountpoint", "fstype", "network"]);
    assert.deepEqual([slash.device, slash.fstype, slash.network], ["/dev/nvme0n1p2", "ext4", false]);
    for (const m of mounts) {
      for (const k of ["total", "used", "free"]) assert.equal(typeof m[k], "number", `${m.mountpoint} ${k}`);
      assert.ok(m.total > 0, m.mountpoint);
      assert.ok(m.used + m.free <= m.total + 4096, m.mountpoint);
      assert.equal(m.netKind, undefined);
      assert.equal(m.unreachable, undefined);
    }
  }),
);

contractTest("mount usage includes completed stored disk bytes and never starts a scan", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fd-mounts-walked-"));
  const table = path.join(dir, "mounts");
  fs.writeFileSync(table, "/dev/a /volume ext4 rw 0 0\n/dev/b /cold ext4 rw 0 0\n");
  try {
    await withAgent({
      setup: (root) => {
        folders(root, "volume", "cold");
        fs.writeFileSync(path.join(root, "volume/data"), "data");
      },
      prefix: "fd-mounts-",
      env: { FILEDECK_PROC_MOUNTS: table, FILEDECK_INDEX_DIR: dir, FILEDECK_DU_WAIT_MS: "60000" },
    }, async (app) => {
      const read = async () => (await getJson(app, "/api/mounts?all=1")).body.mounts;
      const absent = (mount: object) => {
        for (const key of ["walkedBytes", "walkedAt", "unaccountedBytes"]) assert.ok(!(key in mount), key);
      };
      for (const mount of await read()) absent(mount);
      assert.deepEqual((await getJson(app, "/api/jobs")).body.jobs, []);
      const scan = await getJson(app, "/api/du?path=/volume&depth=0&oneFileSystem=1");
      assert.equal(scan.status, 200);
      const [entry] = scan.body.entries;
      const [cold, volume] = await read();
      assert.equal(cold.mountpoint, "/cold");
      absent(cold);
      assert.equal(volume.walkedBytes, entry.diskBytes);
      assert.equal(volume.walkedAt, entry.scannedAt);
      assert.equal(volume.unaccountedBytes, Math.max(0, volume.used - volume.walkedBytes));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

contractTest("stacked mounts: the last one is the visible one, at the place of the first; a pseudo filesystem on top hides a real one", () =>
  withTable(["/dev/a / ext4 rw 0 0", "/dev/b /srv ext4 rw 0 0", "/dev/c /srv xfs rw 0 0", "/dev/a /alias ext4 rw 0 0", "/dev/a /x ext4 rw 0 0", "proc /x proc rw 0 0", ""].join("\n"), ["srv", "alias", "x"], {}, (mounts) => {
    assert.deepEqual(mounts.map((m) => [m.mountpoint, m.device, m.fstype]), [["/", "/dev/a", "ext4"], ["/alias", "/dev/a", "ext4"], ["/srv", "/dev/c", "xfs"]]);
  }),
);

contractTest("tmpfs only under /tmp, runtime mounts (also /dev/shm) and pseudo filesystems are hidden", () =>
  withTable(
    [
      "/dev/a / ext4 rw 0 0",
      "tmpfs /tmp tmpfs rw 0 0",
      "tmpfs /tmp/inner tmpfs rw 0 0",
      "tmpfs /mnt/ram tmpfs rw 0 0",
      "tmpfs /dev/shm tmpfs rw 0 0",
      "/dev/a /var/lib/docker/x ext4 rw 0 0",
      "/dev/a /snap/core ext4 rw 0 0",
      "/dev/a /run/user/1000 ext4 rw 0 0",
      "sysfs /sys sysfs rw 0 0",
      "overlay /ov overlay rw 0 0",
      "",
    ].join("\n"),
    ["tmp/inner", "mnt/ram", "dev/shm", "var/lib/docker/x", "snap/core", "run/user/1000", "sys", "ov"],
    {},
    (mounts) => {
      assert.deepEqual(mounts.map((m) => m.mountpoint), ["/", "/tmp", "/tmp/inner"]);
    },
  ),
);

contractTest("network and FUSE mounts are marked with their kind", () =>
  withTable(
    ["/dev/a / ext4 rw 0 0", "srv:/export /nfs nfs4 rw 0 0", "//nas/share /smb cifs rw 0 0", "u@h:/ /ssh fuse.sshfs rw 0 0", "x /fuse fuse.unknown rw 0 0", ""].join("\n"),
    ["nfs", "smb", "ssh", "fuse"],
    {},
    (mounts) => {
      const kind = (p: string) => mounts.find((m) => m.mountpoint === p);
      assert.equal(kind("/").network, false);
      assert.deepEqual([kind("/nfs").network, kind("/nfs").netKind], [true, "NFS"]);
      assert.deepEqual([kind("/smb").network, kind("/smb").netKind], [true, "SMB/CIFS"]);
      assert.deepEqual([kind("/ssh").network, kind("/ssh").netKind], [true, "SSHFS"]);
      assert.deepEqual([kind("/fuse").network, kind("/fuse").netKind], [true, "FUSE"]);
      assert.deepEqual(Object.keys(kind("/nfs")).slice(0, 5), ["device", "mountpoint", "fstype", "network", "netKind"]);
    },
  ),
);

contractTest("octal escapes in the table are decoded, and a mount whose folder is not there is left out", () =>
  withTable("/dev/a / ext4 rw 0 0\n/dev/b /my\\040disk ext4 rw 0 0\n/dev/c /gone ext4 rw 0 0\n", ["my disk"], {}, (mounts) => {
    assert.deepEqual(mounts.map((m) => m.mountpoint), ["/", "/my disk"]);
  }),
);

contractTest("a mount under a read-only prefix is marked readOnly", () =>
  withTable(hostTable, ["home", "mnt/backup"], { FILEDECK_READONLY: "/home" }, (mounts) => {
    // only the mounts under the prefix are marked
    assert.equal(mounts.find((m) => m.mountpoint === "/home").readOnly, true);
    assert.equal("readOnly" in mounts.find((m) => m.mountpoint === "/"), false);
  }),
);

contractTest("a table that cannot be read gives no mounts", () =>
  withAgent({ prefix: "fd-mounts-", env: { FILEDECK_PROC_MOUNTS: "/nonexistent/mounts-table" } }, async (app) => {
    assert.deepEqual((await getJson(app, "/api/mounts")).body, { mounts: [] });
  }),
);

contractTest("without a setting, a root other than / reads <root>/proc/mounts and shows its mounts as seen from the root", (t) => {
  if (process.platform === "darwin") return void t.skip("macOS has no /proc: the Rust agent runs mount(8)");
  return withAgent(
    {
      setup: (root) => {
        folders(root, "proc/self", "home", "h", "tmp", "var/lib/filedeck");
        const container = ["overlay / overlay rw 0 0", `/dev/nvme0n1p2 ${root} ext4 rw 0 0`, `/dev/nvme0n1p3 ${root}/home ext4 rw 0 0`, "/dev/nvme0n1p2 /tmp ext4 rw 0 0", "/dev/nvme0n1p2 /var/lib/filedeck ext4 rw 0 0", ""].join("\n");
        fs.writeFileSync(path.join(root, "proc/mounts"), container);
        fs.writeFileSync(path.join(root, "proc/self/mountinfo"), [
          "20 1 0:44 / / rw - overlay overlay rw",
          `21 20 259:2 / ${root} rw - ext4 /dev/nvme0n1p2 rw`,
          `22 21 259:3 /docs ${root}/h rw - ext4 /dev/nvme0n1p3 rw`,
          `23 21 259:3 / ${root}/home rw - ext4 /dev/nvme0n1p3 rw`,
          "24 20 259:2 /tmp /tmp rw - ext4 /dev/nvme0n1p2 rw",
        ].join("\n"));
      },
      prefix: "fd-mounts-",
    },
    async (app) => {
      const m = (await getJson(app, "/api/mounts")).body.mounts;
      assert.deepEqual(m.map((x: { device: string; mountpoint: string }) => [x.device, x.mountpoint]), [["/dev/nvme0n1p2", "/"], ["/dev/nvme0n1p3", "/home"]]);
    },
  );
});

contractTest("the mount list needs the token", () =>
  withAgent({ prefix: "fd-mounts-", env: { FILEDECK_PROC_MOUNTS: "/nonexistent/mounts-table" } }, async (app) => {
    assert.equal((await app.anon("/api/mounts")).status, 401);
  }),
);
