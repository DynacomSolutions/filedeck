import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { makeAgentJobs, registerJobRoutes } from "./archive-routes.ts";
import { AgentGroupReader } from "./group-agent.ts";
import { GroupFill } from "./group-fill.ts";
import { mountFill } from "./mount-fill.ts";
import { cgroupMemoryMax, walkRelief as relief } from "./memcg.ts";
import { GroupRulesFile } from "./group-rules.ts";
import { registerSizeRoutes } from "./props.ts";
import { FanWatch, type SizeWriteStats } from "./fanwatch.ts";
import { MacWatch } from "./macwatch.ts";
import { agentError, registerFileRoutes } from "./agent-routes.ts";
import { registerDriveTestRoutes } from "./drive-test.ts";
import { registerModelConvertRoutes } from "./model-convert.ts";
import * as trash from "./trash.ts";
import { onTrashed } from "./fsops.ts";
import { Deadline } from "./deadline.ts";
import { agentAuth, agentUser } from "./agent-auth.ts";
import { USER_HEADER, canReadWholeNode, type UserClaim } from "./auth/identity.ts";
import { DISK_ACCESS_HEADER, MOUNT_SAMPLE_HEADER } from "./disk-history-types.ts";
import { LIVE_SAMPLE_PATH } from "./node-status-types.ts";
import type { LiveSnapshot } from "./hub-store/live-state.ts";
import { sandboxInfo, sandboxSummary } from "./sandbox.ts";
import { audit, trustProxies, type AuditSink } from "./audit.ts";
import { requestGuard } from "./request-guard.ts";
import { readOnlyGuard, hitsReadOnly, isScanExcluded } from "./readonly.ts";
import { withReadOnly } from "./pinwalk.ts";
import type { Config } from "./config.ts";
import { makeResolver, signInAccount, SignInLookups, type AccountResolver } from "./local-accounts.ts";
import { executable } from "./native.ts";
import { HostPam, hostPam } from "./host-pam.ts";
import { registerAgentAuthRoutes } from "./agent-auth-routes.ts";
import { KeyCheck } from "./agent-keys.ts";
import { MIN_VIRTUAL_ABI, WorkerPool, landlockForVirtual, type StartWorker } from "./worker-pool.ts";
import { GateAnswer, accountWorkers, makeWorkerSpecs, rootRequests, workerGate, type AccountWorkers, type WorkerSpecs } from "./agent-workers.ts";
import { groupsAnswer } from "./group-access.ts";
import { registerStatusViewRoutes } from "./status-view.ts";
import { Followers, registerOwnedJobRoutes, sizeAccess } from "./agent-jobs.ts";
import { registerNodeStatus, StatusEventBus } from "./node-status.ts";
import { Holders } from "./holders.ts";
import { registerHolderRoutes } from "./holders-routes.ts";
import { DirWatchers } from "./events/dirwatch.ts";
import { LabelRules } from "./events/labels.ts";
import { heapState } from "./heap.ts";
import { debugLoopback, registerDebugHeap, structureLines, type EntryCounter } from "./debug-heap.ts";
import { startAutoSample } from "./heap-autosample.ts";
import { sizeExcluder } from "./size-exclude.ts";
import { journalLimit } from "./events/journal.ts";
import { ownState } from "./events/own-state.ts";
import { sizeGaugeLines } from "./size-gauges.ts";
import { fillDirectory, fillMountPolicy, listPublicMounts, withWalkedMount, type Mount } from "./mounts.ts";
import { CLEANUP_RECENT_PATH, cleanupRecent } from "./cleanup-recent.ts";
import { PodWatch, inClusterOpener } from "./pod-watch.ts";
import { eventMetrics } from "./events/metrics.ts";
import { leaveBounded } from "./events/leave.ts";
import { registerChangeRoutes } from "./events/routes.ts";
import { startEventSocket, type EventSocket } from "./events/socket.ts";
import type { FeedRef } from "./diff-routes.ts";
import { PressureCollector } from "./pressure/collector.ts";
import { PressureWatcher, parseLevels, registerFsPressureRoutes } from "./events/pressure.ts";
import { iotracePath } from "./pressure/helper.ts";
import { pressureMetricLines, registerPressureRoutes } from "./pressure/routes.ts";
import { LoopHealth } from "./loop-health.ts";
import { APP_VERSION } from "./version.ts";
import { cleanupRunAsProof, RUN_AS_HEADER, runAsStore } from "./auth/run-as.ts";

export interface AgentOptions {
  /** the account lookup (sign-in on); default: `makeResolver` */
  accounts?: AccountResolver;
  /** how the pool starts a worker process; default: through the sandbox launcher */
  startWorker?: StartWorker;
  /** the system users' password check (sign-in on); default: `filedeck-pam` from the host helpers `makeResolver` found, else none */
  pam?: HostPam;
  /** the system users' key check (sign-in on); default: one over the host's account lookup when `makeResolver` found the host helpers, else none */
  keys?: KeyCheck;
  /** pod ephemeral storage on: the pods of this node (default: a list and watch of the Kubernetes API, FILEDECK_POD_STORAGE=on) */
  pods?: { list: () => import("./pod-watch.ts").PodInfo[]; synced: () => boolean; start?: () => void; close?: () => void };
}

/**
 * The agent's app. With sign-in on it also makes the account lookup (started here, awaited by the first request that needs it) and the
 * worker pool, and sends every request that is not one of the root process's own routes to the account's worker (agent-workers.ts).
 * Sign-in off: no lookup, no pool, no gate; every route runs here as before.
 */
export function createAgent(cfg: Config, auditSink?: AuditSink, opts: AgentOptions = {}) {
  const app = new Hono() as Hono & { leave(): Promise<void>; close(): Promise<void> };
  let pool: WorkerPool | undefined;
  let accounts: AccountResolver | undefined;
  let specs: WorkerSpecs | undefined;
  let workers: AccountWorkers | undefined;
  let pam: Promise<HostPam | undefined> | undefined;
  let keys: Promise<KeyCheck | undefined> | undefined;
  let signInLookups: SignInLookups | undefined;
  if (cfg.auth) {
    const made = opts.accounts ? undefined : makeResolver(cfg, (s) => console.error(s));
    const found: Promise<AccountResolver> = opts.accounts ? Promise.resolve(opts.accounts) : made!.then((r) => r.resolver);
    found.catch(() => undefined); // (a failure is answered per request, as a failed lookup)
    // system sign-in: `filedeck-pam` beside the `filedeck-id` that answered; without it every password check answers `unavailable`
    // (an account lookup passed in, as tests do, comes without host helpers: no PAM, and nothing to log)
    pam = opts.pam
      ? Promise.resolve(opts.pam)
      : made
          ?.then(async (r) => {
            if (!r.helpers) throw new Error(r.reason ?? "no host helpers");
            if (!(await executable(path.join(r.helpers.dir, "filedeck-pam")))) throw new Error(`no filedeck-pam in ${r.helpers.dir}`);
            return hostPam(cfg, r.helpers);
          })
          .catch((e: unknown) => {
            console.error(`system sign-in: unavailable (${(e as Error)?.message ?? String(e)})`);
            return undefined;
          });
    // key sign-in: `authorized_keys` read as the user inside the machine's root; only with the host's own account lookup (the
    // /etc/passwd fallback refuses system sign-in), and not for an account lookup passed in without `opts.keys`
    accounts = { resolve: async (name, fresh) => (await found).resolve(name, fresh), forSignIn: async (name) => signInAccount(await found, name) };
    // the sign-in routes' lookups run before anyone is signed in: at most 4 at once (the key check's too)
    signInLookups = new SignInLookups(accounts);
    const lookups = signInLookups;
    keys = opts.keys ? Promise.resolve(opts.keys) : made?.then((r) => (r.helpers ? new KeyCheck({ root: r.helpers.root, accounts: lookups }) : undefined)).catch(() => undefined);
    specs = makeWorkerSpecs(cfg, { live: () => pool?.list().map((w) => w.key) ?? [], uidInUse: (uid) => pool?.usesUid(uid) ?? false });
    const ws = specs;
    // (a worker's own requests to this process, such as its trash folder, are served over its connection only; once a worker has
    // stopped, its account's thumbnail cache is emptied)
    pool = new WorkerPool({ max: cfg.maxWorkers, idleMs: cfg.workerIdleMs, start: opts.startWorker, rootHandler: rootRequests(cfg), onStopped: (s) => ws.stopped(s), beforeStart: (s) => ws.emptied(s.account.uid) });
    // (one set of account rules, epochs included, for the gate and for the root routes that reach a worker)
    workers = accountWorkers({ pool, accounts, spec: specs.spec, bindingStore: runAsStore(cfg.indexDir || (cfg.jobsFile && path.dirname(cfg.jobsFile)), cfg.node) });
    void sandboxInfo().then((i) =>
      console.error(
        landlockForVirtual(i)
          ? `workers: virtual accounts are confined by Landlock ABI ${i.abi}`
          : `workers: virtual accounts are refused here (they need Landlock ABI ${MIN_VIRTUAL_ABI} or newer; this machine has ${i.state === "landlock" ? `ABI ${i.abi}` : "none usable"})`,
      ),
    );
  }
  // Liveness and readiness come first and run nothing else: no sign-in check, no audit line, no worker. They answer from the listener of the main thread, so a probe
  // that waits is a main thread that is stuck, and it says so. `/readyz` turns to 503 from the first moment of a drain (SIGTERM), so no new request is sent here.
  let draining = false;
  app.get("/healthz", (c) => c.text("ok"));
  app.get("/readyz", (c) => (draining ? c.text("draining", 503) : c.text("ok")));
  app.use("*", trustProxies(cfg.trustedProxies));
  // (a debug route called from the loopback of this machine needs neither the agent token nor a claim, and only when the debug routes are on)
  const debugOpen = debugLoopback(cfg.debugProfiling);
  app.use("*", agentAuth(cfg.agentToken, debugOpen));
  // The hub's own capacity poll uses only the agent credential. Public proxy calls cannot set this header.
  app.use("/api/mounts", async (c, next) => {
    if (c.req.method !== "GET" || c.req.header(MOUNT_SAMPLE_HEADER) !== "1" || (cfg.auth && !cfg.agentToken)) return next();
    try {
      return c.json({ mounts: await listPublicMounts(cfg.root, cfg.procMounts, { all: true, history: true, kubeletPodsDir: cfg.kubeletPodsDir }) });
    } catch {
      return c.json({ error: "mount table unavailable" }, 503);
    }
  });
  let readLiveSample: (() => Promise<LiveSnapshot>) | undefined;
  // The hub's own live state poll uses only the agent credential (no user claim). Public proxy calls cannot set this header.
  app.use(LIVE_SAMPLE_PATH, async (c, next) => {
    if (c.req.method !== "GET" || c.req.header(MOUNT_SAMPLE_HEADER) !== "1" || c.req.header(USER_HEADER) !== undefined || (cfg.auth && !cfg.agentToken)) {
      return next();
    }
    if (!readLiveSample) return c.json({ error: "live sample unavailable" }, 503);
    return c.json(await readLiveSample(), 200, { "cache-control": "no-store" });
  });
  app.use("*", agentUser(cfg, auditSink, debugOpen)); // with auth on: a valid signed user header, or 401
  // The worker confirms stat itself. These routes confirm successful checks here.
  for (const route of ["/api/mounts", "/api/du"]) {
    app.use(route, async (c, next) => {
      await next();
      const user = c.get("user");
      if (c.req.method === "GET" && c.res.ok && user && user.asRoot !== true) c.header(DISK_ACCESS_HEADER, "1");
    });
  }
  app.use("*", requestGuard({ maxEdit: cfg.maxEdit, audit: { who: `agent:${cfg.node}`, sink: auditSink } }));
  app.use("*", audit(`agent:${cfg.node}`, auditSink));
  app.use("*", (_c, next) => withReadOnly(cfg.root, cfg.readOnly, next)); // the pinned operations re-check where their descriptors really point
  app.use("*", readOnlyGuard(cfg.root, cfg.readOnly));
  app.use("/api/mounts", async (c, next) => {
    await next();
    if (c.req.method !== "GET" || c.res.status !== 200) return;
    // The worker still chooses which mounts the account can see. Add stored
    // totals only for directories it can list, as on the folder size route.
    const response = c.res;
    const { mounts } = await response.json() as { mounts: Mount[] };
    const allowed = await access?.canList?.(c, mounts.map((m) => m.mountpoint)).catch(() => []);
    const enriched = await Promise.all(mounts.map((m, i) => !allowed || allowed[i]
      ? withWalkedMount(cfg.root, m, (p) => sizes.treeTop(p)) : m));
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    c.res = Response.json({ mounts: enriched }, { headers });
  });
  // sign-in on: from here on, only the root process's own routes are served in this process. The checks above still run as root first
  // (so `readOnlyGuard` answers for read-only volumes before the worker is asked; see workerGate).
  if (pool && accounts && specs) app.use("*", workerGate(cfg, { pool, accounts, spec: specs.spec, workers }));
  Object.assign(app, { pool, workerBase: specs?.base, workerSpecs: specs });
  const root = cfg.root;
  app.get(CLEANUP_RECENT_PATH, async (c) => {
    const claim = c.get("user") as UserClaim | undefined;
    const denied = () => c.json({ error: "no access to this machine" }, 403);
    const signedClaim = c.req.header(USER_HEADER);
    const token = cfg.agentToken;
    if (!claim || !signedClaim || !token || !canReadWholeNode(claim.admin, claim.kind === "virt" ? claim.grants : undefined)) return denied();
    if (claim.kind === "virt" && claim.runAsAttestation === undefined) return denied();
    // A virtual account needs the local account rules. An administrator claim needs none.
    if (claim.kind === "virt" && !workers) return c.json({ error: "local account binding unavailable" }, 503);
    const current = () => !workers || workers.isCurrent(claim);
    if (!current()) return denied();
    const read = workers?.startRootRead(claim) ?? { signal: new AbortController().signal, done() {} };
    try {
      const headers: Record<string, string> = { "cache-control": "no-store" };
      if (claim.kind === "virt") {
        if (claim.runAsAttestation === null) {
          const binding = await workers!.bindRunAs(claim);
          if (read.signal.aborted || !current()) return denied();
          headers[RUN_AS_HEADER] = cleanupRunAsProof(token, cfg.node, signedClaim, binding);
          return c.body(null, 204, headers);
        }
        await workers!.checkRunAs(claim);
        headers[RUN_AS_HEADER] = cleanupRunAsProof(token, cfg.node, signedClaim, claim.runAsAttestation!);
      } else {
        headers[RUN_AS_HEADER] = cleanupRunAsProof(token, cfg.node, signedClaim, "");
      }
      const report = await cleanupRecent(root, cfg.node, new URL(c.req.url).searchParams, undefined, undefined, read.signal);
      if (read.signal.aborted || !current()) return denied();
      if ("error" in report) return c.json(report, 400);
      return c.json(report, 200, headers);
    } catch (error) {
      if (read.signal.aborted || !current() || (error instanceof GateAnswer && error.res.status === 403)) return denied();
      throw error;
    } finally {
      read.done();
    }
  });

  app.onError((e, c) => (e instanceof GateAnswer ? e.res : agentError(e, c))); // (a GateAnswer: the account rules refused, sign-in on)

  if (cfg.auth && signInLookups) {
    const a = signInLookups;
    registerAgentAuthRoutes(app, { pam, keys, accounts: async () => a });
  }
  app.get("/api/info", async (c) => c.json({ node: cfg.node, root: cfg.root, version: APP_VERSION, accessHeader: cfg.auth, watches: files.watches.size, readOnly: cfg.readOnly, sandbox: await sandboxSummary() }));
  // The jobs of this process (kept in the shared job file when there is one), the file routes, the folder sizes and the job list, all over the same jobs
  const jobs = makeAgentJobs(cfg);
  Object.assign(app, { jobs }); // (tests read a job's owner through it)
  const feedRef: FeedRef = {}; // set below, once the watcher exists
  const files = registerFileRoutes(app, cfg, jobs, feedRef);
  registerDriveTestRoutes(app, cfg, jobs);
  registerModelConvertRoutes(app, cfg);
  // sign-in on: sizes and jobs follow the account (agent-jobs.ts); off: as before
  const followers = pool && workers ? new Followers(jobs) : undefined;
  const access = pool && workers && followers ? sizeAccess(cfg, { pool, workers, jobs, followers }) : undefined;
  const sizes = registerSizeRoutes(app, cfg, jobs, access);
  const fillMounts = mountFill(cfg, jobs, sizes, sizes.groupScan);
  // The group rules (the rules file may change while the agent runs), and the fill of the group sizes: when the rules are loaded, at start or when the file changes,
  // a size scan of the lowest priority is queued for each folder that has no stored size (group-fill.ts).
  const rulesFile = cfg.groupRulesFile ? new GroupRulesFile(cfg.groupRulesFile, cfg.node, { initial: cfg.groups, log: (s) => console.error(s), onChange: (rules) => {
    storageGroups.rulesChanged();
    if (cfg.groupsFill) void fill.load(rules).catch((e: Error) => console.error(`groups: the fill of the group sizes failed (${e.message})`));
  } }) : undefined;
  const groupRules = () => rulesFile?.current ?? cfg.groups;
  const storageGroups = new AgentGroupReader(cfg, groupRules, (p) => sizes.groupSize(p));
  const fillExcluded = sizeExcluder(cfg.groupsFillExclude);
  const fill = new GroupFill({
    host: sizes.groupScan,
    survey: (rules) => storageGroups.survey(rules),
    stored: (p) => sizes.groupSize(p),
    log: (s) => console.error(s),
    revalidateMs: cfg.indexRevalidateMs,
    exclude: fillExcluded,
    eligible: async (p) => !isScanExcluded(cfg.scanDeny, p) &&
      !!(await fillDirectory(cfg.root, p, await fillMountPolicy(cfg.root, cfg.procMounts, cfg.kubeletPodsDir))),
    gapMs: cfg.groupsFillGapMs,
    budgetMs: cfg.groupsFillBudgetMs,
    // no new scan while the heap is high or the memory cgroup is tight (the memory relief of the walks is in its back-off)
    paused: () => relief.holding || (cfg.groupsFillPauseHeapPercent > 0 && heapState().percent > cfg.groupsFillPauseHeapPercent),
  });
  storageGroups.fill = fill;
  // The stale sizes of the group folders are loaded once the watcher is ready and this process holds the writer lease (a size is vouched for only then, without a new
  // walk): so a rollout does not walk every group folder again. Before that, at start, only the folders with no stored size are listed.
  let staleWaiting = false;
  const fillStale = async () => {
    if (!cfg.groupsFill || !groupRules().length || staleWaiting) return;
    staleWaiting = true;
    try {
      await sizes.whenWriter();
      await fill.load(groupRules());
    } catch (e) {
      console.error(`groups: the fill of the group sizes failed (${(e as Error).message})`);
    } finally {
      staleWaiting = false;
    }
  };
  Object.assign(app, { groupFill: fill, groupRules: rulesFile, sizes }); // (tests read the fill, load a rules file and take a size lock)
  app.get("/api/groups", async (c) => {
    try {
      return await groupsAnswer(c, { auth: cfg.auth, rules: groupRules(), read: () => storageGroups.read(), access });
    } catch (e) {
      if (e instanceof GateAnswer) throw e;
      return c.json({ error: "storage groups unavailable" }, 503);
    }
  });
  if (pool && workers && followers) registerOwnedJobRoutes(app, jobs, { pool, workers, followers });
  else registerJobRoutes(app, jobs);
  // The event bus (events/bus.ts): every change the watcher sees goes through it to the journal, the subscribers and the folder feed of the compare index and
  // the live change feed. The journal lives next to the other agent state (the index folder), else in a temporary folder that goes with the process.
  let labels = new LabelRules();
  try {
    labels = new LabelRules(cfg.eventsLabels);
  } catch (e) {
    console.error(`FILEDECK_EVENTS_LABELS ignored: ${(e as Error).message}`);
  }
  // The journal's files sit in the page cache of the pod: a journal as big as the memory limit fills the cgroup (row 253), so it is cut to a quarter of the limit
  const journalCap = journalLimit(cfg.eventsJournalBytes, cgroupMemoryMax());
  if (journalCap.clamped) console.error(`event journal: ${cfg.eventsJournalBytes} bytes asked, ${journalCap.bytes} used (a quarter of the memory limit)`);
  const ownJournalDir = cfg.eventsJournalBytes > 0 && cfg.eventsJournalHours > 0 && !cfg.indexDir;
  const journalDir = cfg.eventsJournalBytes > 0 && cfg.eventsJournalHours > 0 ? (cfg.indexDir ? path.join(cfg.indexDir, `changes-${cfg.node}`) : path.join(os.tmpdir(), `filedeck-changes-${cfg.node}-${process.pid}-${randomUUID()}`)) : null;
  const bus = new StatusEventBus({
    node: cfg.node,
    labels,
    journal: { dir: journalDir, maxBytes: journalCap.bytes || undefined, maxAgeMs: cfg.eventsJournalHours * 3600_000 || undefined },
    writer: () => sizes.mayWrite,
    disk: () => sizes.isWriter, // (no usable store, no lease: the journal stays in memory, so two processes never write one folder)
    log: (s) => console.error(s),
  });
  registerChangeRoutes(app, bus);
  Object.assign(app, { events: bus }); // (tests publish to it and read its counters)
  // Live disk pressure (docs/disk-pressure.md): off unless FILEDECK_PRESSURE is on; it samples only while a stream, a request or the metrics scrape asks
  const pressure = cfg.pressure && process.platform === "linux"
    ? new PressureCollector({
        node: cfg.node, intervalMs: cfg.pressureIntervalMs, hostRoot: cfg.root, cgroupRoot: cfg.pressureCgroupRoot, procRoot: cfg.pressureProcRoot,
        labels: cfg.pressureLabels, pathDepth: cfg.pressurePathDepth, iotrace: iotracePath(cfg.pressureIotrace), bus, log: (s) => console.error(s),
      })
    : undefined;
  if (pressure) registerPressureRoutes(app, pressure);
  Object.assign(app, { pressure });
  // Filesystem pressure events (docs/change-events.md): the event flow is the clock for a rate limited statfs. Off without FILEDECK_PRESSURE_LEVELS.
  let fsPressure: PressureWatcher | undefined;
  try {
    const levels = process.platform === "linux" ? parseLevels(cfg.pressureLevels) : undefined;
    if (levels) {
      fsPressure = new PressureWatcher({ root: cfg.root, procMounts: cfg.procMounts, config: levels, bus, onBreach: () => void pressure?.read().catch(() => undefined), log: (s) => console.error(s) });
      registerFsPressureRoutes(app, cfg.node, fsPressure);
    }
  } catch (e) {
    console.error(`FILEDECK_PRESSURE_LEVELS ignored: ${(e as Error).message}`);
  }
  Object.assign(app, { fsPressure });
  const fan = process.platform === "darwin"
    ? new MacWatch(sizes, { root, procMounts: cfg.procMounts, bus, onMountChange: cfg.mountFill ? fillMounts : undefined, onReady: fillMounts, kubeletPodsDir: cfg.kubeletPodsDir })
    : new FanWatch(sizes, { onUnavailable: fillMounts, onReady: () => { fillMounts(); void fillStale(); }, onMountChange: fillMounts, helper: cfg.fanwatch, root, procMounts: cfg.procMounts, kubeletPodsDir: cfg.kubeletPodsDir, handoverMs: cfg.handoverMs, settleMs: cfg.sizeSettleMs, commitMs: cfg.sizeCommitMs, exclude: cfg.sizeExclude, dirtyMax: cfg.sizeDirtyMax, bus, ignorePath: ownState({ node: cfg.node, root, journalDir, stateDir: cfg.indexDir, tmpDir: os.tmpdir() }) });
  const readNodeStatus = registerNodeStatus(app, cfg, sizes, fan, bus);
  readLiveSample = async (): Promise<LiveSnapshot> => {
    const status = await readNodeStatus();
    const list = jobs.list();
    return {
      status,
      sizes: await sizes.liveSummary(status.roots.map((root) => root.path)),
      jobs: {
        running: list.filter((job) => job.state === "running").length,
        queued: list.filter((job) => job.state === "queued").length,
      },
      pressure: { io: null, filesystems: fsPressure?.latest ?? [] },
    };
  };
  app.get(LIVE_SAMPLE_PATH, (c) => c.notFound());
  // Who holds what, live (eBPF, docs/holders.md). Off unless the chart sets FILEDECK_HOLDERS; where the kernel or the permissions refuse it, it says so in its answers.
  const holders = new Holders({ helper: cfg.holders, root, ringMb: cfg.holdersRingMb });
  registerHolderRoutes(app, cfg, holders);
  Object.assign(app, { holders });
  const counters: EntryCounter[] = [() => bus.structureEntries(), () => sizes.structureEntries(), () => (fan instanceof FanWatch ? fan.structureEntries() : {})];
  registerDebugHeap(app, { enabled: cfg.debugProfiling, auth: cfg.auth, counters });
  // with the same switch: one heap sample of its own when the heap passes the threshold, kept in the index folder (the node folder of the journal), at most once in 6 hours
  if (cfg.debugProfiling && cfg.debugAutoHeapPercent > 0 && cfg.indexDir) {
    startAutoSample({ dir: path.join(cfg.indexDir, "heap-samples"), thresholdPercent: cfg.debugAutoHeapPercent, log: (l) => console.error(l) });
  }
  // the views of an account that is not an administrator: only what it may open (status-view.ts)
  registerStatusViewRoutes(app, { auth: cfg.auth, node: cfg.node, token: cfg.agentToken, access, procRoot: cfg.pressureProcRoot, cgroupRoot: cfg.pressureCgroupRoot, gone: (p) => fs.stat(path.join(cfg.root, p)).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT"), status: readNodeStatus, bus, collector: pressure, fsPressure });
  const dirs = new DirWatchers(bus, (v) => fan.covers(v));
  feedRef.feed = dirs;
  sizes.covers = (v, nested) => fan instanceof FanWatch ? fan.covers(v, nested) : fan.covers(v);
  sizes.watchedSince = () => fan.watchedSince();
  sizes.quiet = (v) => fan.settled(v);
  sizes.chainMin = () => fan.chainMin();
  sizes.onReopen = () => fan.storeReplaced();
  // Prometheus text for the size store (outside /api and exempt from the agent token, like /healthz: only counts and ages may ever be served here, nothing that names a path, a node or a size): whether the size store answers from its file, whether its file is damaged and not yet replaced, the queued jobs and the oldest wait
  let podWatch: PodWatch | undefined;
  let podSource = opts.pods;
  if (!podSource && cfg.podStorage) {
    const open = inClusterOpener();
    if (!open) console.error("FILEDECK_POD_STORAGE ignored: this process is not in a Kubernetes pod");
    else {
      podWatch = new PodWatch({ node: cfg.podNodeName, open, log: (s) => console.error(s) });
      podSource = { list: () => podWatch!.table.list(), synced: () => podWatch!.synced, start: () => podWatch!.start(), close: () => podWatch!.close() };
    }
  }
  const gaugeSize = async (v: string) => {
    const g = await sizes.groupSize(v);
    return g ? { bytes: g.bytes, stale: g.stale } : null;
  };
  const health = new LoopHealth();
  app.get("/metrics", async (c) => {
    const health_ = await health.lines();
    const gauges = await sizeGaugeLines({
      node: cfg.node,
      paths: cfg.sizeGauges,
      size: gaugeSize,
      pods: podSource && { ...podSource, mounts: () => fs.readFile(cfg.procMounts, "utf8"), podsDir: cfg.kubeletPodsDir, logsDir: cfg.podLogsDir },
    });
    const h = sizes.health();
    const q = jobs.queuedStats();
    const w = fan.status();
    const load = fan instanceof FanWatch ? fan.pressure() : undefined;
    const sw = (w as { size?: SizeWriteStats }).size ?? { commits: 0, dirtyPaths: 0, lastDirtyPaths: 0, excludedEvents: 0, collapsed: 0, commitSeconds: 0 };
    return c.text(
      [
        "# HELP filedeck_size_store_available 1 when the folder-size store answers from its file, 0 when sizes are not cached",
        "# TYPE filedeck_size_store_available gauge",
        `filedeck_size_store_available ${h.available ? 1 : 0}`,
        "# HELP filedeck_size_store_damaged 1 when the store file is damaged and the agent has not yet replaced it with a new one",
        "# TYPE filedeck_size_store_damaged gauge",
        `filedeck_size_store_damaged ${h.damaged ? 1 : 0}`,
        "# HELP filedeck_jobs_queued Jobs of this process that wait to run",
        "# TYPE filedeck_jobs_queued gauge",
        `filedeck_jobs_queued ${q.count}`,
        "# HELP filedeck_jobs_oldest_queued_seconds Age in seconds of the oldest queued job of this process, 0 when none",
        "# TYPE filedeck_jobs_oldest_queued_seconds gauge",
        `filedeck_jobs_oldest_queued_seconds ${q.oldestSeconds.toFixed(3)}`,
        "# HELP filedeck_size_lock_oldest_wait_seconds Age in seconds of the oldest size-store lock that waits and is not yet granted, 0 when none",
        "# TYPE filedeck_size_lock_oldest_wait_seconds gauge",
        `filedeck_size_lock_oldest_wait_seconds ${sizes.oldestLockWaitSeconds().toFixed(3)}`,
        "# HELP filedeck_watcher_running 1 when the native watcher is running",
        "# TYPE filedeck_watcher_running gauge",
        `filedeck_watcher_running ${w.running ? 1 : 0}`,
        "# HELP filedeck_watcher_ready 1 when all current watcher marks are installed",
        "# TYPE filedeck_watcher_ready gauge",
        `filedeck_watcher_ready ${w.ready ? 1 : 0}`,
        "# HELP filedeck_watcher_mounts_total Current non-pseudo mounts visible to the agent",
        "# TYPE filedeck_watcher_mounts_total gauge",
        `filedeck_watcher_mounts_total ${w.mounts}`,
        "# HELP filedeck_watcher_mounts_watched Current mounts with native event coverage",
        "# TYPE filedeck_watcher_mounts_watched gauge",
        `filedeck_watcher_mounts_watched ${w.watched}`,
        "# HELP filedeck_watcher_mounts_covered Current local mount paths covered by native events, including parent-filesystem coverage",
        "# TYPE filedeck_watcher_mounts_covered gauge",
        `filedeck_watcher_mounts_covered ${w.covered}`,
        "# HELP filedeck_watcher_mounts_unsupported Current local mount paths without a direct helper mark, such as file bind mounts",
        "# TYPE filedeck_watcher_mounts_unsupported gauge",
        `filedeck_watcher_mounts_unsupported ${w.unsupported}`,
        "# HELP filedeck_watcher_mount_aliases Current extra local mount paths sharing a device and filesystem identity",
        "# TYPE filedeck_watcher_mount_aliases gauge",
        `filedeck_watcher_mount_aliases ${w.aliases}`,
        "# HELP filedeck_watcher_mounts_unwatched Current mounts without native event coverage",
        "# TYPE filedeck_watcher_mounts_unwatched gauge",
        `filedeck_watcher_mounts_unwatched ${w.unwatched}`,
        "# HELP filedeck_watcher_mounts_excluded Current virtual or hidden mount-table entries excluded from file metadata coverage",
        "# TYPE filedeck_watcher_mounts_excluded gauge",
        `filedeck_watcher_mounts_excluded ${w.excluded}`,
        "# HELP filedeck_watcher_backlog Folders waiting for durable or in-memory reconciliation",
        "# TYPE filedeck_watcher_backlog gauge",
        `filedeck_watcher_backlog ${w.backlog}`,
        "# HELP filedeck_watcher_lost_events_total Native events lost to overflow",
        "# TYPE filedeck_watcher_lost_events_total counter",
        `filedeck_watcher_lost_events_total ${w.lostEvents}`,
        "# TYPE filedeck_size_walks_active gauge",
        ...(["ui", "cli", "watcher", "groups", "adopted"] as const).map(origin =>
          `filedeck_size_walks_active{origin="${origin}"} ${jobs.liveByOrigin(origin).filter(j => j.state === "running" && (j.kind === "size" || j.kind === "du")).length}`),
        "# TYPE filedeck_size_writer_operations_total counter",
        ...[...sizes.writerOps].map(([op, count]) => `filedeck_size_writer_operations_total{operation="${op}"} ${count}`),
        "# TYPE filedeck_size_busy_deferred gauge",
        `filedeck_size_busy_deferred ${load?.deferred ?? 0}`,
        "# TYPE filedeck_size_busy_retries_total counter",
        `filedeck_size_busy_retries_total ${load?.retries ?? 0}`,
        "# TYPE filedeck_size_hot_subtrees gauge",
        `filedeck_size_hot_subtrees ${load?.hot ?? 0}`,
        "# TYPE filedeck_size_dirty_queue_depth gauge",
        `filedeck_size_dirty_queue_depth ${load?.depth ?? 0}`,
        "# HELP filedeck_size_debounce_seconds Largest window of any queued path",
        "# TYPE filedeck_size_debounce_seconds gauge",
        `filedeck_size_debounce_seconds ${(load?.interval ?? 0) / 1000}`,
        "# HELP filedeck_size_commits_total Batches of changed folders handed to the store",
        "# TYPE filedeck_size_commits_total counter",
        `filedeck_size_commits_total ${sw.commits}`,
        "# HELP filedeck_size_commit_dirty_paths_total Changed folders handed to the size store, summed over all commit rounds",
        "# TYPE filedeck_size_commit_dirty_paths_total counter",
        `filedeck_size_commit_dirty_paths_total ${sw.dirtyPaths}`,
        "# HELP filedeck_size_commit_dirty_paths_last Changed folders of the latest commit round",
        "# TYPE filedeck_size_commit_dirty_paths_last gauge",
        `filedeck_size_commit_dirty_paths_last ${sw.lastDirtyPaths}`,
        "# HELP filedeck_size_commit_collapsed_total Subtrees whose changed folders were merged into one stale mark because the interval held too many",
        "# TYPE filedeck_size_commit_collapsed_total counter",
        `filedeck_size_commit_collapsed_total ${sw.collapsed}`,
        "# HELP filedeck_size_excluded_events_total Change events kept away from the size store by FILEDECK_SIZE_EXCLUDE (the event stream still has them)",
        "# TYPE filedeck_size_excluded_events_total counter",
        `filedeck_size_excluded_events_total ${sw.excludedEvents}`,
        "# HELP filedeck_size_commit_duration_seconds Time the commit rounds took to write and re-read the changed folders",
        "# TYPE filedeck_size_commit_duration_seconds summary",
        `filedeck_size_commit_duration_seconds_sum ${sw.commitSeconds.toFixed(3)}`,
        `filedeck_size_commit_duration_seconds_count ${sw.commits}`,
        "# HELP filedeck_size_store_write_transactions_total Write transactions sent to the size store writer",
        "# TYPE filedeck_size_store_write_transactions_total counter",
        `filedeck_size_store_write_transactions_total ${sizes.writeTransactions}`,
        "# HELP filedeck_walk_cpu_paced_seconds_total Time size walks paused for the container CPU budget or the automatic fill duty cycle",
        "# TYPE filedeck_walk_cpu_paced_seconds_total counter",
        `filedeck_walk_cpu_paced_seconds_total ${((sizes.pace.pacedMs + sizes.fillPacedMs) / 1000).toFixed(3)}`,
        "# HELP filedeck_memcg_relief_charges_total Memory charges the size walks made to let the kernel free dentry and inode cache near the cgroup limit",
        "# TYPE filedeck_memcg_relief_charges_total counter",
        `filedeck_memcg_relief_charges_total ${relief.charges}`,
        "# HELP filedeck_memcg_relief_backoffs_total Times the charges did not help and all walks stopped charging for a back-off",
        "# TYPE filedeck_memcg_relief_backoffs_total counter",
        `filedeck_memcg_relief_backoffs_total ${relief.backoffs}`,
        "# HELP filedeck_memcg_relief_skipped_file_cache_total Checks near the cgroup limit that made no charge because file cache (the event journal) fills it",
        "# TYPE filedeck_memcg_relief_skipped_file_cache_total counter",
        `filedeck_memcg_relief_skipped_file_cache_total ${relief.skippedFileCache}`,
        "# HELP filedeck_groups_fill_excluded_total Group folders the fill left out (FILEDECK_GROUPS_FILL_EXCLUDE)",
        "# TYPE filedeck_groups_fill_excluded_total counter",
        `filedeck_groups_fill_excluded_total ${fill.excluded}`,
        "# HELP filedeck_groups_fill_over_budget_total Fill scans stopped at their time budget (FILEDECK_GROUPS_FILL_BUDGET_MS)",
        "# TYPE filedeck_groups_fill_over_budget_total counter",
        `filedeck_groups_fill_over_budget_total ${fill.overBudget}`,
        "# HELP filedeck_groups_fill_paused_checks_total Times the fill waited because the heap was high or the memory cgroup was tight",
        "# TYPE filedeck_groups_fill_paused_checks_total counter",
        `filedeck_groups_fill_paused_checks_total ${fill.pausedChecks}`,
        "# HELP filedeck_cpu_limit_cores CPU limit of the container in cores, 0 when there is none",
        "# TYPE filedeck_cpu_limit_cores gauge",
        `filedeck_cpu_limit_cores ${sizes.pace.limitCores}`,
        ...structureLines(counters),
        ...health_,
        ...storageGroups.metrics.lines(),
        ...gauges,
        ...holders.metrics(),
        ...eventMetrics(bus, (w as { helper?: Record<string, number> }).helper, (w as { caps?: string }).caps),
        ...(pressure ? await pressureMetricLines(pressure) : []),
        "",
      ].join("\n"),
      200,
      { "content-type": "text/plain; version=0.0.4" },
    );
  });
  // main.ts starts the watcher once the server listens: its backlog work must never delay the port
  let socket: EventSocket | undefined;
  (app as unknown as { startWatcher: () => void }).startWatcher = () => {
    void fan.start();
    if (!(fan instanceof FanWatch) || !cfg.fanwatch) fillMounts();
    holders.start();
    // the group sizes: scans for what has no stored size, then the watcher keeps them current; the rules file is followed from here on
    // At start only the folders with no stored size: before the watcher is ready every stored size looks stale. The stale ones are loaded when it is ready (onReady).
    if (cfg.groupsFill && groupRules().length) void fill.load(groupRules(), { stale: false }).catch((e: Error) => console.error(`groups: the fill of the group sizes failed (${e.message})`));
    rulesFile?.watch();
    podSource?.start?.();
    // the node-local socket for other services on this machine (off unless FILEDECK_EVENTS_SOCKET is set)
    if (cfg.eventsSocket && !socket)
      void startEventSocket(bus, { path: cfg.eventsSocket, group: cfg.eventsSocketGroup || undefined, log: (s) => console.error(s) }).then(
        (s) => (socket = s),
        (e: Error) => console.error(`event socket ${cfg.eventsSocket} not started: ${e.message}`),
      );
  };
  // On SIGTERM, at once (not after the connections drain): stop the jobs (their rows are handed to the next process), hand the watcher's events and watched time
  // to the store, and release the size store's writer lease, so the next process can write while this one is still answering its last requests.
  let leaving: Promise<void> | undefined;
  const leave = () =>
    (leaving ??= (async () => {
      draining = true;
      // The slow steps have a limit, then the journal is closed whatever happened: it writes what is pending and the time the watching ended (the next
      // writer's coverage check reads it), and it must do that before the hard exit of the process. The bus is closed here once, and only here.
      await leaveBounded(
        async () => {
          holders.close();
          await Promise.all([jobs.interrupt(), pool?.close()]);
          await specs?.close(); // (no worker runs any more)
          await fan.handover();
          await socket?.close();
        },
        () => bus.close(ownJournalDir),
        cfg.leaveStepsMs,
        (s) => console.error(s),
      );
      await sizes.releaseLease();
    })());
  app.leave = leave;

  // Trash retention: every volume's trash loses what is older than the age limit, then its oldest items while it is over its cap. No timer runs while the
  // trash is empty. One one-shot timer waits for the next deadline: the oldest item's age limit, a short delay after an item went in (for the cap), or a retry
  // after a failed removal. A first sweep a minute after start finds what the last process left. One sweep at a time.
  let sweeping = false;
  let trashedMeanwhile = false;
  const retentionOn = cfg.trashSweepMs > 0 && (cfg.trashMaxAgeDays > 0 || cfg.trashMaxPercent > 0 || cfg.trashMaxBytes > 0);
  const capOn = cfg.trashMaxPercent > 0 || cfg.trashMaxBytes > 0;
  const ageMs = cfg.trashMaxAgeDays * 86400_000;
  const settle = Math.min(60_000, cfg.trashSweepMs);
  const sweepAt = new Deadline(() => void sweepTrash());
  const sweepTrash = async () => {
    if (sweeping || leaving) return;
    sweeping = true;
    trashedMeanwhile = false;
    let oldest = Infinity;
    let failed = 0;
    try {
      const policy = {
        maxAgeDays: cfg.trashMaxAgeDays,
        maxPercent: cfg.trashMaxPercent,
        maxBytes: cfg.trashMaxBytes,
        blocked: (v: string) => hitsReadOnly(root, cfg.readOnly, v), // only a read-only volume: its trash folder sits at its top, never in a read-only folder below it (each removal checks that too)
        seen: (at: number) => void (oldest = Math.min(oldest, at)),
      };
      // (outside a request: the pinned removals check read-only prefixes in a scope of their own, like a job)
      for (const r of await withReadOnly(root, cfg.readOnly, () => trash.applyRetention(root, cfg.procMounts, policy))) {
        failed += r.failed;
        console.error(JSON.stringify({ trashRetention: r.volume, removed: r.removed, freedBytes: r.freed, failed: r.failed }));
      }
    } catch (e) {
      failed++;
      console.error(JSON.stringify({ trashRetention: "failed", error: String((e as Error)?.message ?? e) }));
    } finally {
      sweeping = false;
    }
    if (leaving) return;
    // the next deadline: the oldest item left reaches the age limit; a failure is tried again after a delay; an empty trash waits for the next item
    const now = Date.now();
    sweepAt.set(
      Math.min(
        oldest !== Infinity && ageMs > 0 ? Math.max(oldest + ageMs, now + 1000) : Infinity,
        failed ? now + cfg.trashSweepMs : Infinity,
        trashedMeanwhile ? now + settle : Infinity, // an item went in during the sweep: it may have been missed
      ),
    );
  };
  const stopTrashWatch = retentionOn
    ? onTrashed((m) => {
        if (leaving) return;
        trashedMeanwhile = true;
        // an item that goes in now reaches the age limit at the latest after `ageMs`; the cap is checked a short while after the delete (one sweep for a burst)
        if (capOn) sweepAt.arm(Date.now() + settle);
        else sweepAt.arm(m.deletedAt + ageMs);
      })
    : undefined;
  if (retentionOn) sweepAt.set(Date.now() + settle);
  (app as unknown as { sweepTrash: () => Promise<void> }).sweepTrash = sweepTrash;

  app.close = async () => {
    stopTrashWatch?.();
    rulesFile?.close();
    fill.close();
    podSource?.close?.();
    sweepAt.clear();
    health.close();
    pressure?.close();
    fsPressure?.close();
    await leave();
    files.close();
    dirs.close();
    await sizes.close(); // Wait for the SQLite connections to close.
  };

  return app;
}
