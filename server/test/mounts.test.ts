import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import promises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { countMountExclusions, fillMountPolicy, listPublicMounts, parseMounts, readWatchMountSnapshot, rebaseMountTable, readMountTable, readMountRoots, withWalkedMount } from "../src/mounts.ts";

const hostTable = "/dev/nvme0n1p2 / ext4 rw 0 0\n/dev/nvme0n1p3 /home ext4 rw 0 0\nproc /proc proc rw 0 0\n";
const containerTable = [
  "overlay / overlay rw 0 0",
  "/dev/nvme0n1p2 /host ext4 rw 0 0",
  "/dev/nvme0n1p3 /host/home ext4 rw 0 0",
  "/dev/nvme0n1p2 /tmp ext4 rw 0 0",
  "/dev/nvme0n1p2 /var/lib/filedeck ext4 rw 0 0",
  "",
].join("\n");

test("host-style table parses to host mounts", () => {
  assert.deepEqual(parseMounts(hostTable).map((m) => m.mountpoint), ["/", "/home"]);
});

test("runtime groups sum successful probes and respect the worker's mount filter", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-group-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pods = "/var/lib/kubelet/pods";
  const points = [`${pods}/a/secret`, `${pods}/b/secret`, `${pods}/c/secret`];
  const table = path.join(dir, "mounts");
  fs.writeFileSync(table, points.map((point) => `tmpfs ${point} tmpfs rw 0 0\n`).join(""));
  const probe = t.mock.method(promises, "statfs", async (point: string) => {
    if (point === points[2]) throw new Error("unreadable");
    const bsize = point === points[0] ? 100 : 200;
    return { bsize, blocks: 10, bfree: 4, bavail: 3, type: 0, files: 0, ffree: 0 };
  });
  const opts = { all: true, kubeletPodsDir: pods };
  assert.deepEqual(await listPublicMounts("/", table, opts), [{
    device: "tmpfs", mountpoint: pods, fstype: "tmpfs", network: false,
    total: 3000, free: 900, used: 1800, runtime: true, group: true, count: 3,
  }]);
  assert.equal(probe.mock.callCount(), 3);
  assert.deepEqual(await listPublicMounts("/", table, { ...opts, history: true }), []);
  assert.equal(probe.mock.callCount(), 3);
  const restricted = await listPublicMounts("/", table, { ...opts, include: (point) => point === points[0] });
  assert.deepEqual(restricted.map(({ mountpoint, group }) => [mountpoint, group]), [[points[0], undefined]]);
  assert.equal(probe.mock.callCount(), 4);
});

test("stored mount usage clamps to zero and omits partial or replaced directories", async () => {
  const { dev, ino } = fs.statSync(os.tmpdir());
  const mount = { device: "/dev/a", mountpoint: "/", fstype: "ext4", total: 1024, free: 512, used: 512, network: false };
  const row = { dev, ino, scanned_at: 123, tot: { disk: 1024 } };
  assert.deepEqual(await withWalkedMount(os.tmpdir(), mount, async () => row), {
    ...mount, walkedBytes: 1024, walkedAt: 123, unaccountedBytes: 0,
  });
  assert.deepEqual(await withWalkedMount(os.tmpdir(), mount, async () => ({ ...row, partial: true })), mount);
  assert.deepEqual(await withWalkedMount(os.tmpdir(), mount, async () => ({ ...row, ino: ino + 1 })), mount);
});
test("container-style table is rebased to host mount points and drops entries outside root", () => {
  const m = parseMounts(rebaseMountTable(containerTable, "/host"));
  assert.deepEqual(m.map((x) => [x.device, x.mountpoint]), [["/dev/nvme0n1p2", "/"], ["/dev/nvme0n1p3", "/home"]]);
  assert.equal(rebaseMountTable(hostTable, "/"), hostTable);
});

test("readMountTable falls back to the rebased /proc/mounts when /proc/1/mounts is unreadable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mt-"));
  try {
    fs.mkdirSync(path.join(root, "proc"));
    fs.writeFileSync(path.join(root, "proc/mounts"), containerTable.replaceAll("/host", root));
    const out = parseMounts(await readMountTable(root, `${root}/proc/1/mounts`));
    assert.deepEqual(out.map((x) => x.mountpoint), ["/", "/home"]);
    assert.equal(await readMountTable(root, `${root}/elsewhere`), "");
    fs.writeFileSync(path.join(root, "proc/1-direct"), hostTable);
    assert.equal(await readMountTable(root, path.join(root, "proc/1-direct")), hostTable);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("config default mount table: host init for a host root, own table for /", () => {
  assert.equal(loadConfig({ FILEDECK_ROOT: "/host" } as NodeJS.ProcessEnv).procMounts, "/host/proc/1/mounts");
  assert.equal(loadConfig({ FILEDECK_ROOT: "/" } as NodeJS.ProcessEnv).procMounts, "/proc/mounts");
  assert.equal(loadConfig({ FILEDECK_ROOT: "/host", FILEDECK_PROC_MOUNTS: "/x" } as NodeJS.ProcessEnv).procMounts, "/x");
});

test("mounts stacked on one mount point: the last one is the visible one, for the device (parseMounts) and for the folder it shows (readMountRoots)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-stack-"));
  try {
    const table = ["/dev/a / ext4 rw 0 0", "/dev/b /srv ext4 rw 0 0", "/dev/c /srv xfs rw 0 0", "/dev/a /alias ext4 rw 0 0"].join("\n") + "\n";
    const info = [
      "10 1 8:1 / / rw - ext4 /dev/a rw",
      "11 10 8:2 /one /srv rw - ext4 /dev/b rw",
      "12 10 8:3 /two /srv rw - xfs /dev/c rw",
      "13 10 8:1 /alias-root /alias rw - ext4 /dev/a rw",
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "mounts"), table);
    fs.writeFileSync(path.join(dir, "mountinfo"), info);
    const m = parseMounts(table);
    assert.deepEqual(m.map((x) => [x.mountpoint, x.device, x.fstype]), [["/", "/dev/a", "ext4"], ["/srv", "/dev/c", "xfs"], ["/alias", "/dev/a", "ext4"]], "the visible mount, in the order of the first");
    const roots = await readMountRoots("/", path.join(dir, "mounts"));
    assert.equal(roots.get("/srv"), "/two", "the root of the same (last) mount");
    assert.equal(roots.get("/alias"), "/alias-root");
    assert.equal(roots.get("/"), "/");
    // a pseudo filesystem mounted over a real one hides it
    assert.deepEqual(parseMounts("/dev/a /x ext4 rw 0 0\nproc /x proc rw 0 0\n"), []);
    // no mountinfo beside the table: no roots
    assert.equal((await readMountRoots("/", path.join(dir, "nowhere", "mounts"))).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transient containerd, kubelet and overlayfs runtime mounts are excluded while real storage mounts stay visible", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-runtime-"));
  try {
    const table = [
      "/dev/nvme0n1p2 / ext4 rw 0 0",
      "/dev/nvme0n1p3 /srv ext4 rw 0 0",
      "/dev/nvme0n1p4 /srv/k3s/rancher/k3s/storage ext4 rw 0 0",
      "overlay /srv/k3s/rancher/k3s/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/42/fs overlay rw 0 0",
      "overlayfs /var/lib/rancher/k3s/agent/containerd/tmpmounts/containerd-mount123 overlayfs rw 0 0",
      "/dev/nvme0n1p3 /srv/k3s/rancher/k3s/agent/containerd/tmpmounts/containerd-mount456 ext4 rw 0 0",
      "/dev/nvme0n1p3 /srv/k3s/rancher/k3s/agent/kubelet/pods/abc/volumes/kubernetes.io~projected/kube-api ext4 rw 0 0",
      "/dev/nvme0n1p2 /run/containerd/io.containerd.runtime.v2.task/k8s.io/pod1/rootfs ext4 rw 0 0",
      "/dev/nvme0n1p2 /custom/kubelet/pods/p1/etc-hosts ext4 rw 0 0",
      "shm /srv/k3s/rancher/k3s/agent/containerd/io.containerd.grpc.v1.cri/sandboxes/s1/shm shm rw 0 0",
    ].join("\n") + "\n";
    const mountsPath = path.join(dir, "mounts");
    fs.writeFileSync(mountsPath, table);
    const parsed = parseMounts(table, { kubeletPodsDir: "/custom/kubelet/pods" });
    assert.deepEqual(parsed.map((m) => m.mountpoint), ["/", "/srv", "/srv/k3s/rancher/k3s/storage"]);
    assert.equal(await countMountExclusions("/", mountsPath, "/custom/kubelet/pods"), 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readWatchMountSnapshot reads mountinfo once and skips statfs when only excluded runtime mounts churn", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-snap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mountsPath = path.join(dir, "mounts");
  const infoPath = path.join(dir, "mountinfo");
  const baseInfo = [
    "10 1 8:1 / / rw - ext4 /dev/nvme0n1p2 rw",
    "11 10 8:2 / /srv rw - ext4 /dev/nvme0n1p3 rw",
    "12 11 0:42 / /srv/k3s/rancher/k3s/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/1/fs rw - overlay overlay rw",
  ].join("\n") + "\n";
  fs.writeFileSync(infoPath, baseInfo);

  const statfsMock = t.mock.method(promises, "statfs", async () => ({
    bsize: 4096, blocks: 1000, bfree: 500, bavail: 400, type: 0, files: 0, ffree: 0,
  }));

  const first = await readWatchMountSnapshot("/", mountsPath, "/var/lib/kubelet/pods");
  assert.equal(first.unchanged, false);
  assert.equal(first.rawCount, 2);
  assert.equal(first.excluded, 1);
  assert.equal(first.roots.get("/srv"), "/");
  assert.equal(statfsMock.mock.callCount(), 2);

  // Add 50 transient containerd/kubelet runtime mounts: visibleKey is unchanged so statfs is skipped.
  const churn = Array.from({ length: 50 }, (_, i) =>
    `${20 + i} 11 0:${50 + i} / /srv/k3s/rancher/k3s/agent/containerd/tmpmounts/m${i} rw - overlayfs overlay rw`,
  ).join("\n") + "\n";
  fs.writeFileSync(infoPath, baseInfo + churn);
  const second = await readWatchMountSnapshot("/", mountsPath, "/var/lib/kubelet/pods", first.visibleKey);
  assert.equal(second.unchanged, true);
  assert.equal(second.rawCount, 2);
  assert.equal(second.excluded, 51);
  assert.equal(statfsMock.mock.callCount(), 2, "statfs must be skipped when only excluded mounts changed");

  // Changing a visible bind root invalidates visibleKey and triggers statfs.
  fs.writeFileSync(infoPath, baseInfo.replace("11 10 8:2 / /srv", "11 10 8:2 /sub /srv"));
  const third = await readWatchMountSnapshot("/", mountsPath, "/var/lib/kubelet/pods", second.visibleKey);
  assert.equal(third.unchanged, false);
  assert.equal(third.roots.get("/srv"), "/sub");
  assert.equal(statfsMock.mock.callCount(), 4);

  // Unmounting and remounting the same path/device/root with a new mount ID invalidates visibleKey.
  fs.writeFileSync(infoPath, baseInfo.replace("11 10 8:2 / /srv", "99 10 8:2 /sub /srv"));
  const fourth = await readWatchMountSnapshot("/", mountsPath, "/var/lib/kubelet/pods", third.visibleKey);
  assert.equal(fourth.unchanged, false);
  assert.equal(fourth.identities.get("/srv"), "99\x008:2");
  assert.equal(statfsMock.mock.callCount(), 6);
});

test("fillMountPolicy caches layout across repeated calls with many runtime mounts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-pol-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mountsPath = path.join(dir, "mounts");
  const infoPath = path.join(dir, "mountinfo");
  const lines = [
    "10 1 8:1 / / rw - ext4 /dev/nvme0n1p2 rw",
    "11 10 8:2 / /srv rw - ext4 /dev/nvme0n1p3 rw",
  ];
  for (let i = 0; i < 200; i++) {
    lines.push(`${20 + i} 11 0:${60 + i} / /var/lib/kubelet/pods/p${i}/volumes/kubernetes.io~projected/kube-api rw - tmpfs tmpfs rw`);
  }
  fs.writeFileSync(infoPath, lines.join("\n") + "\n");
  const pol = await fillMountPolicy("/", mountsPath, "/var/lib/kubelet/pods");
  const l1 = pol.layout("/", true);
  const l2 = pol.layout("/", true);
  assert.equal(l1, l2);
  assert.equal(pol.eligible("/srv/app"), true);
  assert.equal(pol.eligible("/var/lib/kubelet/pods/p0/volumes/kubernetes.io~projected/kube-api"), false);
});
