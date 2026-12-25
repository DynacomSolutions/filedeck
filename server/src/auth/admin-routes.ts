import type { Context, Hono } from "hono";
import type { Config } from "../config.ts";
import type { VaultStore } from "../vault-switch.ts";
import type { Identity, NodeAccess } from "./identity.ts";
import type { Awaitable } from "../hub-store/index.ts";
import type { AccountChangeResult, AccountMutation } from "../hub-store/auth.ts";
import { AccountError, hashPasswordAsync, type AccountRecord, type Accounts } from "./store.ts";
import type { Sessions, SessionInfo } from "./sessions.ts";
import type { SourceAccess, SourceGrants } from "./source-grants.ts";
import { currentUser } from "./context.ts";
import { sessionKeyOf } from "./routes.ts";
import { keyFingerprint } from "./sshkey.ts";
import { InputError, MAX_KEYS, accountName, newPassword, nodeAccess, publicKey, sourceAccess, systemName, tailnetLinks } from "./account-input.ts";
import { LinkTaken, type Link, type TailnetLinks } from "./tailnet-links.ts";
import { MAX_BOOKMARKS_FILTER, parseViewAs, resolveViewAsIdentity, type BookmarkEntry } from "./view-as.ts";

/**
 * The admin routes (`/api/admin/*`, hub, sign-in on only). A gate in front of them lets through only a caller with a session (never the
 * `du` API token) whose account is an administrator at that very moment: a system user named in FILEDECK_ADMINS, or a virtual account
 * whose stored `admin` flag is true. It reads both on every call, so a flag taken away ends access at the next call, without signing
 * in again. Every call, GET too, gets an audit line (audit.ts, `adminBody`). Every change to an account goes through `changed`.
 */

export interface AdminAccountsLookup {
  get(name: string): Awaitable<AccountRecord | undefined>;
}

export interface AdminAccountsLike extends AdminAccountsLookup {
  list(): Awaitable<AccountRecord[]>;
  keys(name: string): Awaitable<string[]>;
  identity(kind: "virt", name: string): Awaitable<Identity | undefined>;
  epochOf(kind: "sys" | "virt", name: string): Awaitable<number>;
  mutate?(callerSessionKey: string, change: AccountMutation): Promise<AccountChangeResult>;
  tx?<T>(fn: () => T): T;
  create?(a: Parameters<Accounts["create"]>[0]): void;
  update?(name: string, patch: Parameters<Accounts["update"]>[1]): void;
  addKey?(name: string, key: string): void;
  removeKey?(name: string, fingerprint: string): void;
  remove?(name: string): void;
  bumpEpoch?(kind: "sys" | "virt", name: string): number;
}

export interface AdminSessionsLike {
  peek(key: string): Awaitable<boolean>;
  publicId(key: string): string;
  list(): Awaitable<SessionInfo[]>;
  endById(id: string): Awaitable<boolean>;
}

export interface AdminSourceGrantsLike {
  forAccount(kind: "sys" | "virt", name: string): Awaitable<Record<string, SourceAccess>>;
  accounts(kind: "sys" | "virt"): Awaitable<string[]>;
  setForAccount?(kind: "sys" | "virt", name: string, grants: Record<string, SourceAccess>): void;
  removeAccount?(kind: "sys" | "virt", name: string): void;
}

export interface AdminLinksLike {
  forAccount(kind: "sys" | "virt", name: string): Awaitable<Link[]>;
  accounts(kind: "sys" | "virt"): Awaitable<string[]>;
  counts(kind: "sys" | "virt", name: string, mode: "socket" | "headers" | null): Awaitable<boolean>;
  setForAccount?(kind: "sys" | "virt", name: string, links: Link[]): void;
  removeAccount?(kind: "sys" | "virt", name: string): void;
}

export interface AdminDeps {
  cfg: Config;
  accounts: AdminAccountsLike;
  sessions: AdminSessionsLike;
  sourceGrants: AdminSourceGrantsLike;
  vault: Pick<VaultStore, "forgetAll" | "countUnowned" | "forgetUnowned">;
  /** the configured machines, by name */
  nodes: string[];
  /** the network sources */
  sources: { name: string; type: string }[];
  /** The tailnet links (logins and tags) of every account. */
  links: AdminLinksLike;
  /** The configured Tailscale source, or null when none is: decides whether a link counts for the last administrator (`lockOut`). */
  tailscale: "socket" | "headers" | null;
  /** Whether a system user exists on a machine: true, false, or undefined when the machine did not answer. */
  systemExists?: (node: string, name: string) => Promise<boolean | undefined>;
  /**
   * Called when an ended session held an act-as-root switch (the hub's `onAsRootEnd`, as at sign-out): the jobs started under that
   * switch are cancelled on the machines. A rejection is ignored.
   */
  onAsRootEnd?: (name: string, until: number) => Promise<void>;
  /** The hub's `accountChanged`: epoch raised, sessions and streams ended, hub and agent jobs cancelled. `before` is from before the change. */
  changed: (before: Identity) => Promise<void>;
  /** Server-side "View as this account" preview of visible nodes and network sources. */
  viewAs?: (target: Identity) => Promise<{ nodes: unknown[]; sources: unknown[] }>;
  /** Server-side "View as this account" bookmark filter following `canUseNode`, grants and source access. */
  filterBookmarks?: (target: Identity, bookmarks: BookmarkEntry[]) => Promise<BookmarkEntry[]>;
}

/** Whether `id` is an administrator now: read from FILEDECK_ADMINS and the store, never from the identity's own `admin`. */
export function isAdmin(cfg: Config, accounts: Accounts, id: Identity | undefined): boolean;
export function isAdmin(cfg: Config, accounts: AdminAccountsLookup, id: Identity | undefined): Awaitable<boolean>;
export function isAdmin(cfg: Config, accounts: AdminAccountsLookup, id: Identity | undefined): Awaitable<boolean> {
  if (!id) return false;
  if (id.kind === "sys") return cfg.admins.includes(id.name);
  const res = accounts.get(id.name);
  if (res && typeof (res as PromiseLike<unknown>).then === "function") {
    return Promise.resolve(res).then((a) => a?.admin === true);
  }
  return (res as AccountRecord | undefined)?.admin === true;
}

const notFound = (c: Context) => c.json({ error: "not found" }, 404);

/** A virtual account as administrators see it: never its password hash, keys only as fingerprint, type and comment. */
export type AccountView = {
  name: string;
  admin: boolean;
  hasPassword: boolean;
  keys: { fingerprint: string; type: string; comment?: string }[];
  nodes: Record<string, NodeAccess>;
  sources: Record<string, SourceAccess>;
  sessions: number;
  /** its tailnet links, by subject */
  tailnet: Link[];
};

/** A system user the hub knows of: named in FILEDECK_ADMINS, given a source grant or a tailnet link, or signed in now. */
export type SystemView = { name: string; admin: boolean; sources: Record<string, SourceAccess>; sessions: number; tailnet: Link[] };

type TailnetMode = AdminDeps["tailscale"];

/** Whether a list of links holds one that can sign in with `mode`: as `TailnetLinks.counts`, on a list not yet written. */
const listCounts = (list: readonly Link[], mode: TailnetMode): boolean =>
  mode === "socket" ? list.length > 0 : mode === "headers" ? list.some((l) => l.kind === "login") : false;

const NO_ADMIN_LEFT = "this would leave no administrator who can sign in";

/** What `wouldLockOut` needs to know of one virtual account. `signIn`: it has a password, a key or a tailnet link that counts. */
export type LockoutAccount = { name: string; admin: boolean; hasPassword: boolean; keys: number; linked: boolean };
export type LockoutChange = { name: string; admin?: boolean; password?: null; keysLeft?: number; links?: readonly Link[]; deleted?: true };

/**
 * The rule of `lockOut` on plain data, so the SQLite and the Postgres stores share it. Only when FILEDECK_ADMINS is empty: system
 * administrators come from there, and no screen can take them away.
 */
export function wouldLockOut(systemAdmins: number, all: readonly LockoutAccount[], mode: TailnetMode, change: LockoutChange): boolean {
  if (systemAdmins > 0) return false;
  return !all.some((a) => {
    if (a.name !== change.name) return a.admin && (a.hasPassword || a.keys > 0 || a.linked);
    if (change.deleted) return false;
    const admin = change.admin ?? a.admin;
    const password = change.password === null ? false : a.hasPassword;
    const keys = change.keysLeft ?? a.keys;
    const linked = change.links ? listCounts(change.links, mode) : a.linked;
    return admin && (password || keys > 0 || linked);
  });
}

/**
 * Whether `change` to the virtual account `change.name` would leave no administrator who can sign in (a virtual account with the admin
 * flag and a password, a key, or a tailnet link that counts for `mode`: docs/superpowers/specs/2026-11-18-tailscale-sign-in-design.md,
 * decision 7; no link counts with no source, and only a login link with the headers source). `password: null` removes the password,
 * `keysLeft` is how many keys it keeps, `links` the tailnet links it keeps, `deleted` removes the account. Read from the store as it is
 * now, so the caller runs it in the same store transaction as the write, with no `await` between them.
 */
export function lockOut(
  cfg: Config,
  accounts: Accounts,
  links: Pick<TailnetLinks, "counts">,
  mode: TailnetMode,
  change: LockoutChange,
): boolean {
  if (cfg.admins.length > 0) return false;
  return wouldLockOut(cfg.admins.length, accounts.list().map((a) => ({
    name: a.name,
    admin: a.admin,
    hasPassword: a.passwordHash !== null,
    keys: accounts.keys(a.name).length,
    linked: links.counts("virt", a.name, mode),
  })), mode, change);
}

/** A refusal decided inside a store transaction: thrown there (so it rolls back) and answered with this status and text. */
class Refused extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** A stored key line as administrators see it. */
function keyView(line: string): AccountView["keys"][number] | undefined {
  const fingerprint = keyFingerprint(line);
  const m = /^(\S+)\s+\S+(?:\s+(.*))?$/.exec(line.trim());
  if (!fingerprint || !m) return undefined;
  const comment = m[2]?.trim();
  return { fingerprint, type: m[1]!, ...(comment ? { comment } : {}) };
}

/** Sign-in off: there are no admin routes, and `/api/admin/*` is 404 (not the web app). */
export function registerAdminOff(app: Hono): void {
  app.all("/api/admin/*", notFound);
}

export function registerAdmin(app: Hono, deps: AdminDeps): void {
  const { cfg, accounts, sessions, vault } = deps;

  app.use("/api/admin/*", async (c, next) => {
    if (sessionKeyOf(c) === undefined || !(await isAdmin(cfg, accounts, currentUser()))) return c.json({ error: "administrators only" }, 403);
    await next();
  });

  /** A JSON object body, or an InputError. */
  const objectBody = async (c: Context): Promise<Record<string, unknown>> => {
    const b = (await c.req.json().catch(() => undefined)) as unknown;
    if (typeof b !== "object" || b === null || Array.isArray(b)) throw new InputError("the body must be a JSON object");
    return b as Record<string, unknown>;
  };
  /**
   * Runs a route; an InputError becomes 400 with its text (which never repeats a password or a key), a `Refused` its own status, and the
   * store's "exists" and "no such account" 409 and 404.
   */
  const checked = (fn: (c: Context) => Promise<Response>) => async (c: Context) => {
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof InputError) return c.json({ error: e.message }, 400);
      if (e instanceof Refused) return c.json({ error: e.message }, e.status);
      // a login or tag linked to another account (the primary key decided it, inside the transaction, which rolled back)
      if (e instanceof LinkTaken) return c.json({ error: e.message }, 409);
      if (e instanceof AccountError && e.message === "exists") return c.json({ error: "exists" }, 409);
      if (e instanceof AccountError && e.message === "no such account") return notFound(c);
      throw e;
    }
  };

  const refuseMutation = (result: AccountChangeResult, messages?: Partial<Record<"conflict" | "not-found", string>>): void => {
    if (result.status === "committed") return;
    if (result.status === "forbidden") throw new Refused(403, "administrators only");
    if (result.status === "not-found") throw new Refused(404, messages?.["not-found"] ?? "not found");
    if (result.status === "last-admin") throw new Refused(409, NO_ADMIN_LEFT);
    throw new Refused(409, messages?.conflict ?? "exists");
  };

  app.get("/api/admin/overview", async (c) =>
    c.json({ nodes: [...deps.nodes], sources: deps.sources.map((s) => ({ name: s.name, type: s.type })), systemAdmins: [...cfg.admins], unownedPasswords: await vault.countUnowned(), tailscale: deps.tailscale }),
  );

  app.get("/api/admin/sessions", async (c) => {
    const key = sessionKeyOf(c);
    const mine = key === undefined ? undefined : sessions.publicId(key);
    const list: (SessionInfo & { current?: true })[] = (await sessions.list()).map((s) => (s.id === mine ? { ...s, current: true as const } : s));
    return c.json({ sessions: list });
  });

  // One session ends (its streams too); the account epoch stays and its jobs go on: they belong to the account, not the session. Its
  // act-as-root switch ends with it exactly as at sign-out: read first, then the session goes, then the switch's root jobs are cancelled.
  app.delete("/api/admin/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const s = (await sessions.list()).find((x) => x.id === id);
    const was = s?.kind === "sys" && s.asRootUntil !== undefined ? { name: s.name, until: s.asRootUntil } : undefined;
    if (!(await sessions.endById(id))) return notFound(c);
    if (was && deps.onAsRootEnd) await deps.onAsRootEnd(was.name, was.until).catch(() => undefined);
    return c.json({ ok: true });
  });

  // Every session of one account ends: through `changed`, so its epoch rises and its jobs are cancelled too.
  app.post(
    "/api/admin/end-sessions",
    checked(async (c) => {
      const b = await objectBody(c);
      let before: Identity;
      if (b.kind === "virt") {
        if (typeof b.name !== "string") throw new InputError("name must be text");
        const id = await accounts.identity("virt", b.name);
        if (!id) return notFound(c);
        before = id;
      } else if (b.kind === "sys") {
        const name = systemName(b.name);
        before = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: await accounts.epochOf("sys", name) };
      } else throw new InputError("kind must be sys or virt");
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        refuseMutation(await accounts.mutate(key, { type: "revoke", kind: before.kind, name: before.name }));
      }
      await deps.changed(before);
      return c.json({ ok: true });
    }),
  );

  // Saved passwords from when sign-in was off have no owner and serve nobody now.
  app.delete("/api/admin/vault/unowned", async (c) => c.json({ removed: await vault.forgetUnowned() }));

  /* ------------------------------------------------------------------------------------------------------------- virtual accounts */

  const knownNodes = () => new Set(deps.nodes);
  const knownSources = () => new Set(deps.sources.map((x) => x.name));
  /** How many valid sessions each `kind:name` has now. */
  const sessionCounts = async (): Promise<Map<string, number>> => {
    const m = new Map<string, number>();
    for (const s of await sessions.list()) m.set(`${s.kind}:${s.name}`, (m.get(`${s.kind}:${s.name}`) ?? 0) + 1);
    return m;
  };
  const view = async (name: string, counts?: Map<string, number>): Promise<AccountView | undefined> => {
    const a = await accounts.get(name);
    if (!a) return undefined;
    const map = counts ?? await sessionCounts();
    return {
      name: a.name,
      admin: a.admin,
      hasPassword: a.passwordHash !== null,
      keys: (await accounts.keys(a.name)).flatMap((l) => keyView(l) ?? []),
      nodes: a.nodes,
      sources: await deps.sourceGrants.forAccount("virt", a.name),
      sessions: map.get(`virt:${a.name}`) ?? 0,
      tailnet: await deps.links.forAccount("virt", a.name),
    };
  };
  /** A system user as administrators see it. */
  const systemView = async (name: string, counts?: Map<string, number>): Promise<SystemView> => {
    const map = counts ?? await sessionCounts();
    return {
      name,
      admin: cfg.admins.includes(name),
      sources: await deps.sourceGrants.forAccount("sys", name),
      sessions: map.get(`sys:${name}`) ?? 0,
      tailnet: await deps.links.forAccount("sys", name),
    };
  };
  /** The view after a change, or 404 when the account went meanwhile (another administrator deleted it). */
  const answer = async (c: Context, name: string, status: 200 | 201 = 200) => {
    const v = await view(name);
    return v ? c.json(v, status) : notFound(c);
  };
  /**
   * The gate's check again, inside the store transaction: a route that waited on the machines (or for the hash) may have outlived the
   * caller's admin flag or session. Either gone: `Refused` 403, and nothing is written.
   */
  const callerHolds = (c: Context): void => {
    const key = sessionKeyOf(c);
    if (key === undefined || !(sessions as Sessions).peek(key) || !isAdmin(cfg, accounts as Accounts, currentUser())) throw new Refused(403, "administrators only");
  };
  /** The current virtual account `name`, or `Refused` 404. For use inside the store transaction. */
  const current = (name: string): Identity => {
    const id = (accounts as Accounts).identity("virt", name);
    if (!id) throw new Refused(404, "not found");
    return id;
  };

  /**
   * Asks the machines, before any store write (decision 8): a machine that knows `name` as a system user refuses it (409); a machine
   * that says a `runAs` does not exist (or is root there) refuses it (400). A machine that does not answer blocks nothing.
   */
  const askMachines = async (name: string | undefined, nodes: Record<string, NodeAccess>): Promise<void> => {
    const ask = deps.systemExists;
    if (!ask) return;
    const q = (node: string, user: string) => ask(node, user).catch(() => undefined);
    const runAs = Object.entries(nodes);
    const [clash, users] = await Promise.all([
      name === undefined ? Promise.resolve([]) : Promise.all(deps.nodes.map((node) => q(node, name))),
      Promise.all(runAs.map(([node, a]) => q(node, a.runAs))),
    ]);
    const at = clash.findIndex((v) => v === true);
    if (at >= 0) throw new Refused(409, `a system user has this name on ${deps.nodes[at]}`);
    const missing = users.findIndex((v) => v === false);
    if (missing >= 0) {
      const [node, a] = runAs[missing]!;
      throw new InputError(`run-as user ${a.runAs} does not exist on ${node}`);
    }
  };

  /** Checked key lines, each fingerprint once (a repeated one: 409 `key already added`). */
  const keyList = (v: unknown): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new InputError("keys must be a list");
    if (v.length > MAX_KEYS) throw new InputError(`at most ${MAX_KEYS} keys per account`);
    const lines = v.map(publicKey);
    const fps = lines.map(keyFingerprint);
    if (new Set(fps).size !== fps.length) throw new Refused(409, "key already added");
    return lines;
  };

  app.get("/api/admin/accounts", async (c) => {
    const counts = await sessionCounts();
    const list: AccountView[] = [];
    for (const a of await accounts.list()) {
      const v = await view(a.name, counts);
      if (v) list.push(v);
    }
    const names = new Set<string>([...cfg.admins, ...(await deps.sourceGrants.accounts("sys")), ...(await deps.links.accounts("sys"))]);
    for (const s of await sessions.list()) if (s.kind === "sys") names.add(s.name);
    const system: SystemView[] = await Promise.all([...names].sort().map((name) => systemView(name, counts)));
    return c.json({ accounts: list, system });
  });

  app.post(
    "/api/admin/accounts",
    checked(async (c) => {
      const b = await objectBody(c);
      const name = accountName(b.name, cfg.admins);
      const password = b.password === undefined || b.password === null ? undefined : newPassword(b.password);
      if (b.admin !== undefined && typeof b.admin !== "boolean") throw new InputError("admin must be true or false");
      const admin = b.admin === true;
      const nodes = b.nodes === undefined ? {} : nodeAccess(b.nodes, knownNodes());
      const sources = b.sources === undefined ? {} : sourceAccess(b.sources, knownSources());
      const keys = keyList(b.keys);
      const tailnet = b.tailnet === undefined ? [] : tailnetLinks(b.tailnet);
      if (await accounts.get(name)) throw new Refused(409, "exists");
      await askMachines(name, nodes);
      // hashed before the transaction, so the write lock is not held for it
      const passwordHash = password === undefined ? undefined : await hashPasswordAsync(password);
      // a new account has no sessions and no work, so nothing to end: no `changed`
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        refuseMutation(await accounts.mutate(key, { type: "create", account: { name, passwordHash, admin, nodes, sources, links: tailnet, keys } }));
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteGrants = deps.sourceGrants as SourceGrants;
        const sqliteLinks = deps.links as TailnetLinks;
        sqliteAccounts.tx(() => {
          callerHolds(c);
          sqliteAccounts.create({ name, passwordHash, admin, nodes });
          for (const k of keys) sqliteAccounts.addKey(name, k);
          sqliteGrants.setForAccount("virt", name, sources);
          // always, `[]` too: links left under the name (as source grants) are never the new account's
          sqliteLinks.setForAccount("virt", name, tailnet);
        });
      }
      // Saved passwords left under the name (one a late request saved for the deleted account of that name) are not this account's.
      // Only after `create` has passed: a create that loses with "exists" leaves the live account's entries alone. The vault may be written
      // by another pod, so this is a call that waits, and it stays out of the store transaction.
      await vault.forgetAll("virt:" + name);
      return await answer(c, name, 201);
    }),
  );

  app.patch(
    "/api/admin/accounts/:name",
    checked(async (c) => {
      const name = c.req.param("name") ?? "";
      if (!(await accounts.get(name))) return notFound(c);
      const b = await objectBody(c);
      const patch: { password?: null; passwordHash?: string; admin?: boolean; nodes?: Record<string, NodeAccess> } = {};
      const password = b.password === null || b.password === undefined ? b.password : newPassword(b.password);
      if (password === null) patch.password = null;
      if (b.admin !== undefined) {
        if (typeof b.admin !== "boolean") throw new InputError("admin must be true or false");
        patch.admin = b.admin;
      }
      if (b.nodes !== undefined) patch.nodes = nodeAccess(b.nodes, knownNodes());
      const sources = b.sources === undefined ? undefined : sourceAccess(b.sources, knownSources());
      const tailnet = b.tailnet === undefined ? undefined : tailnetLinks(b.tailnet);
      if (Object.keys(patch).length === 0 && password === undefined && sources === undefined && tailnet === undefined) {
        throw new InputError("nothing to change: give password, admin, nodes, sources or tailnet");
      }
      if (patch.nodes) await askMachines(undefined, patch.nodes);
      // hashed before the transaction, so the write lock is not held for it
      if (typeof password === "string") patch.passwordHash = await hashPasswordAsync(password);
      // the check and every write in one transaction, no await between them; `changed` after the commit
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        const id = await accounts.identity("virt", name);
        if (!id) return notFound(c);
        refuseMutation(await accounts.mutate(key, {
          type: "update",
          name,
          patch: { ...patch, ...(sources ? { sources } : {}), ...(tailnet ? { links: tailnet } : {}) },
        }), { conflict: "a tailnet link is already linked to another account" });
        before = id;
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteGrants = deps.sourceGrants as SourceGrants;
        const sqliteLinks = deps.links as TailnetLinks;
        before = sqliteAccounts.tx(() => {
          callerHolds(c);
          const id = current(name);
          if (
            (patch.admin === false || patch.password === null || tailnet !== undefined) &&
            lockOut(cfg, sqliteAccounts, sqliteLinks, deps.tailscale, {
              name,
              ...(patch.admin === false ? { admin: false } : {}),
              ...(patch.password === null ? { password: null } : {}),
              ...(tailnet !== undefined ? { links: tailnet } : {}),
            })
          ) {
            throw new Refused(409, NO_ADMIN_LEFT);
          }
          sqliteAccounts.update(name, patch);
          if (sources) sqliteGrants.setForAccount("virt", name, sources);
          if (tailnet) sqliteLinks.setForAccount("virt", name, tailnet);
          sqliteAccounts.bumpEpoch("virt", name);
          return id;
        });
      }
      await deps.changed(before);
      return await answer(c, name);
    }),
  );

  app.post(
    "/api/admin/accounts/:name/keys",
    checked(async (c) => {
      const name = c.req.param("name") ?? "";
      if (!(await accounts.get(name))) return notFound(c);
      const b = await objectBody(c);
      const line = publicKey(b.publicKey);
      const fp = keyFingerprint(line);
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        const id = await accounts.identity("virt", name);
        if (!id) return notFound(c);
        refuseMutation(await accounts.mutate(key, { type: "add-key", name, publicKey: line }), { conflict: "key already added" });
        before = id;
      } else {
        const sqliteAccounts = accounts as Accounts;
        before = sqliteAccounts.tx(() => {
          callerHolds(c);
          const id = current(name);
          const have = sqliteAccounts.keys(name);
          // the store keys rows on the whole line, comment included: the same key with another comment would be a second row
          if (have.some((l) => keyFingerprint(l) === fp)) throw new Refused(409, "key already added");
          if (have.length >= MAX_KEYS) throw new Refused(409, `at most ${MAX_KEYS} keys per account`);
          sqliteAccounts.addKey(name, line);
          sqliteAccounts.bumpEpoch("virt", name);
          return id;
        });
      }
      await deps.changed(before);
      return await answer(c, name);
    }),
  );

  app.delete(
    "/api/admin/accounts/:name/keys/:fingerprint",
    checked(async (c) => {
      const name = c.req.param("name") ?? "";
      const fp = c.req.param("fingerprint") ?? "";
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        const id = await accounts.identity("virt", name);
        if (!id) return notFound(c);
        refuseMutation(await accounts.mutate(key, { type: "remove-key", name, fingerprint: fp }), { "not-found": "no such key" });
        before = id;
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteLinks = deps.links as TailnetLinks;
        before = sqliteAccounts.tx(() => {
          callerHolds(c);
          const id = current(name);
          const have = sqliteAccounts.keys(name);
          const left = have.filter((l) => keyFingerprint(l) !== fp).length;
          if (left === have.length) throw new Refused(404, "no such key");
          if (lockOut(cfg, sqliteAccounts, sqliteLinks, deps.tailscale, { name, keysLeft: left })) throw new Refused(409, NO_ADMIN_LEFT);
          sqliteAccounts.removeKey(name, fp);
          sqliteAccounts.bumpEpoch("virt", name);
          return id;
        });
      }
      await deps.changed(before);
      return await answer(c, name);
    }),
  );

  app.delete(
    "/api/admin/accounts/:name",
    checked(async (c) => {
      const name = c.req.param("name") ?? "";
      // One store transaction (BEGIN IMMEDIATE, so two hubs of a rollout cannot both pass the check): the check, the source grants and tailnet links, the
      // epoch, then the account and its keys. The old sessions end without the epoch (a session of a missing virtual account is invalid).
      // `remove` keeps the epoch in retired_accounts one above the live one, so the retired epoch (two above the epoch before the delete,
      // with the raise here) is above every epoch an agent or a running job saw, and a name made again starts above it.
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        const id = await accounts.identity("virt", name);
        if (!id) return notFound(c);
        refuseMutation(await accounts.mutate(key, { type: "remove", name }));
        before = id;
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteGrants = deps.sourceGrants as SourceGrants;
        const sqliteLinks = deps.links as TailnetLinks;
        before = sqliteAccounts.tx(() => {
          callerHolds(c);
          const id = current(name);
          if (lockOut(cfg, sqliteAccounts, sqliteLinks, deps.tailscale, { name, deleted: true })) throw new Refused(409, NO_ADMIN_LEFT);
          sqliteGrants.removeAccount("virt", name);
          sqliteLinks.removeAccount("virt", name);
          sqliteAccounts.bumpEpoch("virt", name);
          sqliteAccounts.remove(name);
          return id;
        });
      }
      // The saved passwords live in another database, so they go after the commit. A failure there is logged and never skips `changed`
      // (a new account of this name forgets them when it is made).
      try {
        await vault.forgetAll("virt:" + name);
      } catch (e) {
        console.error(`account change: the saved passwords of virt:${name} were not forgotten (${(e as Error).message}); a new account of that name forgets them`);
      }
      // sessions, streams and jobs end (epochOf now reads the retired epoch)
      await deps.changed(before);
      return c.json({ ok: true });
    }),
  );

  /* ------------------------------------------------------------------------------------------------------------------- system users */

  // A system user's network sources, replaced as a whole (`{}` takes them all away). Never root. The change ends the user's sessions,
  // streams and jobs, as every account change does.
  app.put(
    "/api/admin/system/:name/sources",
    checked(async (c) => {
      const name = systemName(c.req.param("name") ?? "");
      const b = await objectBody(c);
      const sources = sourceAccess(b.sources, knownSources());
      // the check and every write in one transaction, the epoch raised last; `changed` after the commit
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        before = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: await accounts.epochOf("sys", name) };
        refuseMutation(await accounts.mutate(key, { type: "system-access", name, access: { sources } }));
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteGrants = deps.sourceGrants as SourceGrants;
        before = sqliteAccounts.tx((): Identity => {
          callerHolds(c);
          const id: Identity = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: sqliteAccounts.epochOf("sys", name) };
          sqliteGrants.setForAccount("sys", name, sources);
          sqliteAccounts.bumpEpoch("sys", name);
          return id;
        });
      }
      await deps.changed(before);
      return c.json(await systemView(name));
    }),
  );

  // A system user's tailnet links, replaced as a whole (`[]` removes them all). Never root (`systemName`). A list that is not empty is
  // first checked against the machines, outside the transaction: when at least one machine answers and none says the user exists (a root
  // account answers no), it is refused; a machine that does not answer blocks nothing, and every Tailscale sign-in asks again. Then the
  // check, the links and the epoch in one transaction; `changed` after the commit, so sessions signed in through a removed link end.
  app.put(
    "/api/admin/system/:name/tailnet",
    checked(async (c) => {
      const name = systemName(c.req.param("name") ?? "");
      const b = await objectBody(c);
      const list = tailnetLinks(b.links);
      const ask = deps.systemExists;
      if (list.length > 0 && ask) {
        const answers = await Promise.all(deps.nodes.map((node) => ask(node, name).catch(() => undefined)));
        if (answers.some((v) => v !== undefined) && !answers.includes(true)) throw new InputError(`no machine has a system user ${name}`);
      }
      let before: Identity;
      if (accounts.mutate) {
        const key = sessionKeyOf(c);
        if (key === undefined) throw new Refused(403, "administrators only");
        before = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: await accounts.epochOf("sys", name) };
        refuseMutation(await accounts.mutate(key, { type: "system-access", name, access: { links: list } }), { conflict: "a tailnet link is already linked to another account" });
      } else {
        const sqliteAccounts = accounts as Accounts;
        const sqliteLinks = deps.links as TailnetLinks;
        before = sqliteAccounts.tx((): Identity => {
          callerHolds(c);
          const id: Identity = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: sqliteAccounts.epochOf("sys", name) };
          sqliteLinks.setForAccount("sys", name, list);
          sqliteAccounts.bumpEpoch("sys", name);
          return id;
        });
      }
      await deps.changed(before);
      return c.json(await systemView(name));
    }),
  );

  if (deps.viewAs) {
    const readViewAs = deps.viewAs;
    app.get("/api/admin/view-as", async (c) => {
      const raw = c.req.query("target") ?? (c.req.query("kind") && c.req.query("name") ? `${c.req.query("kind")}:${c.req.query("name")}` : undefined);
      const target = raw ? parseViewAs(raw) : null;
      if (!target) return c.json({ error: "invalid view-as target; use kind and name or target=sys:<name>|virt:<name>" }, 400);
      const targetId = await resolveViewAsIdentity(target, cfg, accounts);
      if (!targetId) return c.json({ error: "account not found" }, 404);
      const visible = await readViewAs(targetId);
      return c.json({ account: { kind: targetId.kind, name: targetId.name, admin: targetId.admin }, ...visible }, 200, { "cache-control": "no-store" });
    });
  }
  if (deps.filterBookmarks) {
    const filterMarks = deps.filterBookmarks;
    app.post("/api/admin/view-as/bookmarks", async (c) => {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "the body must be a JSON object" }, 400);
      const raw = typeof body.target === "string" ? body.target : typeof body.kind === "string" && typeof body.name === "string" ? `${body.kind}:${body.name}` : undefined;
      const target = raw ? parseViewAs(raw) : null;
      if (!target) return c.json({ error: "invalid view-as target; use kind and name or target=sys:<name>|virt:<name>" }, 400);
      if (!Array.isArray(body.bookmarks) || body.bookmarks.length > MAX_BOOKMARKS_FILTER) {
        return c.json({ error: `bookmarks must be a list of at most ${MAX_BOOKMARKS_FILTER} entries` }, 400);
      }
      const bookmarks: BookmarkEntry[] = [];
      for (const item of body.bookmarks) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return c.json({ error: "each bookmark must have node and path" }, 400);
        const { node, path: p } = item as { node?: unknown; path?: unknown };
        if (typeof node !== "string" || typeof p !== "string") return c.json({ error: "each bookmark must have node and path" }, 400);
        bookmarks.push({ node, path: p });
      }
      const targetId = await resolveViewAsIdentity(target, cfg, accounts);
      if (!targetId) return c.json({ error: "account not found" }, 404);
      const filtered = await filterMarks(targetId, bookmarks);
      return c.json({ account: { kind: targetId.kind, name: targetId.name, admin: targetId.admin }, bookmarks: filtered }, 200, { "cache-control": "no-store" });
    });
  }

  // Any other admin path is 404, also for a GET (not the web app). Routes added later go above this line.
  app.all("/api/admin/*", notFound);
}
