export const HUB_SCHEMA = "filedeck";

/**
 * Rolling-upgrade compatibility window for additive schema changes.
 * Rollout order: deploy new hub pods against v4 (live-state degrades to in-memory until v5 exists),
 * then run the v5 migration once all pods are on the new release; running pods adopt v5 automatically.
 */
export const MIN_COMPATIBLE_SCHEMA_VERSION = 4;
export const LIVE_STATE_SCHEMA_VERSION = 5;

// Use a transaction lock for the schema, and separate transaction locks for auth and samples.
export const MIGRATION_LOCK = 1480874001;
export const AUTH_CHANGE_LOCK = 1480874002;
export const DISK_CYCLE_LOCK = 1480874003;
// Serialises challenge bounds. Held only through the issue transaction.
export const CHALLENGE_LOCK = 1480874004;
// Serialises the pruning of rate limit keys. Taken with a try, so a second pruner skips the work and never waits or deadlocks.
export const LIMIT_PRUNE_LOCK = 1480874005;
// Serialises the pruning of the fixed-window rule keys (`take`). It is apart from LIMIT_PRUNE_LOCK, so a steady stream of
// successful `take` calls cannot make every sign-in prune skip. Taken with a try, like LIMIT_PRUNE_LOCK.
export const TAKE_PRUNE_LOCK = 1480874006;

export const migrations = [{
  version: 1,
  sql: `
    CREATE TABLE filedeck.vault_entries (
      id text PRIMARY KEY, node text NOT NULL, scope text NOT NULL CHECK (scope IN ('file', 'folder')),
      path text NOT NULL, fid text, owner text, remembered boolean NOT NULL,
      created bigint NOT NULL, last_used bigint NOT NULL, blob bytea NOT NULL
    );
    CREATE UNIQUE INDEX vault_entries_key ON filedeck.vault_entries ((coalesce(owner, '')), node, scope, path);
    CREATE INDEX vault_entries_fid ON filedeck.vault_entries (node, fid);

    CREATE TABLE filedeck.hub_identity (id integer PRIMARY KEY CHECK (id = 1), hub_id text NOT NULL);
    CREATE TABLE filedeck.accounts (
      name text PRIMARY KEY, password_hash text, admin boolean NOT NULL, epoch bigint NOT NULL DEFAULT 0, nodes text NOT NULL
    );
    CREATE TABLE filedeck.account_keys (
      name text NOT NULL REFERENCES filedeck.accounts(name) ON DELETE CASCADE,
      public_key text NOT NULL, PRIMARY KEY (name, public_key)
    );
    CREATE TABLE filedeck.sys_users (name text PRIMARY KEY, epoch bigint NOT NULL DEFAULT 0);
    CREATE TABLE filedeck.retired_accounts (name text PRIMARY KEY, epoch bigint NOT NULL);
    CREATE TABLE filedeck.hub_flags (name text PRIMARY KEY, value text NOT NULL);
    CREATE TABLE filedeck.source_grants (
      source text NOT NULL, kind text NOT NULL CHECK (kind IN ('sys', 'virt')),
      name text NOT NULL, write boolean NOT NULL, PRIMARY KEY (source, kind, name)
    );
    CREATE INDEX source_grants_account ON filedeck.source_grants (kind, name);
    CREATE TABLE filedeck.tailnet_links (
      subject text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('login', 'tag')),
      account_kind text NOT NULL CHECK (account_kind IN ('sys', 'virt')),
      name text NOT NULL, created bigint NOT NULL
    );
    CREATE INDEX tailnet_links_account ON filedeck.tailnet_links (account_kind, name);
    CREATE TABLE filedeck.sessions (
      id text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('sys', 'virt')), name text NOT NULL,
      created bigint NOT NULL, last_used bigint NOT NULL, epoch bigint NOT NULL,
      as_root_until bigint, root_switch_id bigint, address text, method text,
      tailnet_subject text, tailnet_login text, tailnet_node text, tailnet_source text, tailnet_device text
    );
    CREATE INDEX sessions_account ON filedeck.sessions (kind, name);
    CREATE INDEX sessions_created ON filedeck.sessions (created);
    CREATE INDEX sessions_last_used ON filedeck.sessions (last_used);
    CREATE INDEX sessions_root_expiry ON filedeck.sessions (as_root_until) WHERE as_root_until IS NOT NULL;
    CREATE TABLE filedeck.auth_challenges (
      id bytea PRIMARY KEY, name text NOT NULL, address text NOT NULL, expires_at bigint NOT NULL
    );
    CREATE INDEX auth_challenges_expiry ON filedeck.auth_challenges (expires_at);
    CREATE INDEX auth_challenges_name ON filedeck.auth_challenges (name, expires_at);
    CREATE INDEX auth_challenges_address ON filedeck.auth_challenges (address, expires_at);
    CREATE TABLE filedeck.rate_limits (
      rule text NOT NULL, subject text NOT NULL, window_start bigint NOT NULL, count integer NOT NULL,
      streak integer NOT NULL DEFAULT 0, blocked_until bigint, generation bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (rule, subject)
    );
    CREATE TABLE filedeck.rate_reservations (
      id text PRIMARY KEY, name_rule text NOT NULL, name_subject text NOT NULL, address_subject text NOT NULL,
      name_generation bigint NOT NULL, address_generation bigint NOT NULL, expires_at bigint NOT NULL
    );
    CREATE INDEX rate_reservations_expiry ON filedeck.rate_reservations (expires_at);
    -- Acquire AUTH_CHANGE_LOCK before allocating IDs. Hold it until commit.
    CREATE TABLE filedeck.auth_changes (
      id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, event jsonb NOT NULL, switch_id bigint, created bigint NOT NULL
    );
    CREATE TABLE filedeck.auth_change_cursors (reader text PRIMARY KEY, change_id bigint NOT NULL);
    -- Keep this row after logout or expiry. Allocate each switch under its account row lock.
    CREATE TABLE filedeck.root_switches (name text PRIMARY KEY, last_id bigint NOT NULL);
    CREATE SEQUENCE filedeck.root_switch_id_seq AS bigint;

    CREATE TABLE filedeck.disk_cycle (id integer PRIMARY KEY CHECK (id = 1), time bigint NOT NULL);
    CREATE TABLE filedeck.disk_fs (
      id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      node text NOT NULL, mountpoint text NOT NULL, device text NOT NULL,
      seen bigint NOT NULL, aliases text NOT NULL DEFAULT '[]', time bigint, total bigint, used bigint,
      free bigint, high boolean, UNIQUE (node, mountpoint, device)
    );
    CREATE INDEX disk_fs_seen ON filedeck.disk_fs (seen);
    CREATE TABLE filedeck.disk_sample (
      fs bigint NOT NULL REFERENCES filedeck.disk_fs(id) ON DELETE CASCADE, time bigint NOT NULL,
      total bigint NOT NULL, used bigint NOT NULL, free bigint NOT NULL, high boolean NOT NULL, PRIMARY KEY (fs, time)
    );
    CREATE INDEX disk_sample_time ON filedeck.disk_sample (time);
    CREATE TABLE filedeck.disk_hour (
      fs bigint NOT NULL REFERENCES filedeck.disk_fs(id) ON DELETE CASCADE, hour bigint NOT NULL, time bigint NOT NULL,
      total bigint NOT NULL, used bigint NOT NULL, free bigint NOT NULL, high boolean NOT NULL, PRIMARY KEY (fs, hour)
    );
    CREATE INDEX disk_hour_time ON filedeck.disk_hour (time);

    CREATE TABLE filedeck.hub_jobs (
      id text PRIMARY KEY, scope text NOT NULL, kind text NOT NULL, title text NOT NULL,
      params text, view text NOT NULL, state text NOT NULL, owner text NOT NULL, beat bigint NOT NULL,
      cancel integer NOT NULL DEFAULT 0, created_at bigint NOT NULL, finished_at bigint,
      seen_at bigint NOT NULL DEFAULT 0, "user" text, lease_until bigint,
      fence bigint NOT NULL DEFAULT 0, checkpoint text
    );
    CREATE INDEX hub_jobs_scope ON filedeck.hub_jobs (scope, state);
    CREATE INDEX hub_jobs_lease ON filedeck.hub_jobs (lease_until) WHERE state IN ('queued', 'running');
    CREATE TABLE filedeck.push_vapid (id integer PRIMARY KEY CHECK (id = 1), public text NOT NULL, private text NOT NULL);
    CREATE TABLE filedeck.push_subs (
      endpoint text PRIMARY KEY, p256dh text NOT NULL, auth text NOT NULL, owner text NOT NULL,
      session text, until bigint, created bigint NOT NULL
    );
    CREATE INDEX push_subs_owner ON filedeck.push_subs (owner);
    CREATE INDEX push_subs_session ON filedeck.push_subs (session);
    CREATE TABLE filedeck.push_sent (
      key text PRIMARY KEY, claim text, claim_until bigint, at bigint,
      CHECK ((claim IS NOT NULL AND claim_until IS NOT NULL AND at IS NULL) OR
             (claim IS NULL AND claim_until IS NULL AND at IS NOT NULL))
    );
    CREATE INDEX push_sent_claim_expiry ON filedeck.push_sent (claim_until);
    CREATE INDEX push_sent_retention ON filedeck.push_sent (at);

    CREATE TABLE filedeck.mcp_owners (
      session_id text PRIMARY KEY, grant_fingerprint text NOT NULL, owner_pod_uid text NOT NULL,
      lease_until bigint NOT NULL, capacity integer NOT NULL CHECK (capacity > 0)
    );
    CREATE INDEX mcp_owners_grant ON filedeck.mcp_owners (grant_fingerprint, lease_until);
  `,
}, {
  version: 2,
  sql: `
    CREATE TABLE filedeck.sharing_tokens (
      digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
      id text NOT NULL UNIQUE, kind text NOT NULL CHECK (kind IN ('sys', 'virt')),
      name text NOT NULL, epoch bigint NOT NULL CHECK (epoch BETWEEN -9007199254740991 AND 9007199254740991),
      label text NOT NULL, node text,
      expires_at bigint NOT NULL CHECK (expires_at BETWEEN -9007199254740991 AND 9007199254740991)
    );
    CREATE INDEX sharing_tokens_owner ON filedeck.sharing_tokens (kind, name, epoch, expires_at);
    CREATE INDEX sharing_tokens_expiry ON filedeck.sharing_tokens (expires_at);
  `,
}, {
  // Auth item 3: keep every failure time, so the shared limiter is the sliding window of the SQLite hub.
  // window_start is the time of the last failure for a sign-in key, or the window start for a fixed-window rule.
  version: 3,
  sql: `
    ALTER TABLE filedeck.rate_limits ADD COLUMN times bigint[] NOT NULL DEFAULT '{}';
    CREATE INDEX rate_limits_rule_start ON filedeck.rate_limits (rule, window_start);
    ALTER TABLE filedeck.rate_reservations
      ADD COLUMN attempt_at bigint NOT NULL DEFAULT 0,
      ADD COLUMN address_raised boolean NOT NULL DEFAULT false,
      ADD COLUMN address_until bigint NOT NULL DEFAULT 0,
      ADD COLUMN address_previous_until bigint NOT NULL DEFAULT 0;
  `,
}, {
  version: 4,
  sql: `
    CREATE TABLE filedeck.account_run_as (
      name text NOT NULL REFERENCES filedeck.accounts(name) ON DELETE CASCADE,
      node text NOT NULL,
      epoch bigint NOT NULL,
      attestation text NOT NULL,
      PRIMARY KEY (name, node)
    );
    CREATE TABLE filedeck.tailnet_handoff_nonces (
      jti text PRIMARY KEY,
      expires_at bigint NOT NULL
    );
    CREATE INDEX tailnet_handoff_nonces_exp ON filedeck.tailnet_handoff_nonces (expires_at);
  `,
}, {
  version: 5,
  sql: `
    -- One database-clock claim across all hubs. No connection is held while polling agents.
    CREATE TABLE filedeck.live_cycle (
      id integer PRIMARY KEY CHECK (id = 1), started_at bigint NOT NULL, published_at bigint
    );
    CREATE TABLE filedeck.live_nodes (
      node text PRIMARY KEY,
      observed_at bigint NOT NULL, updated_at bigint NOT NULL,
      state text NOT NULL CHECK (state IN ('available', 'unavailable', 'unsupported')),
      snapshot jsonb,
      CHECK ((state = 'available') = (snapshot IS NOT NULL))
    );
  `,
}];

const edit = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const upsert = ["SELECT", "INSERT", "UPDATE"];
const append = ["SELECT", "INSERT"];
export const runtimeTablePrivileges: Record<string, readonly string[]> = {
  schema_migrations: ["SELECT"],
  vault_entries: edit,
  hub_identity: append,
  accounts: edit,
  account_keys: ["SELECT", "INSERT", "DELETE"],
  account_run_as: edit,
  sys_users: upsert,
  retired_accounts: edit,
  hub_flags: append,
  source_grants: edit,
  tailnet_links: edit,
  tailnet_handoff_nonces: ["SELECT", "INSERT", "DELETE"],
  sessions: edit,
  sharing_tokens: ["SELECT", "INSERT", "DELETE"],
  auth_challenges: ["SELECT", "INSERT", "DELETE"],
  rate_limits: edit,
  rate_reservations: edit,
  auth_changes: append,
  auth_change_cursors: upsert,
  root_switches: upsert,
  live_cycle: upsert,
  live_nodes: edit,
  disk_cycle: upsert,
  disk_fs: edit,
  disk_sample: edit,
  disk_hour: edit,
  hub_jobs: edit,
  push_vapid: append,
  push_subs: edit,
  push_sent: edit,
  mcp_owners: edit,
};

export const runtimeSequences = ["auth_changes_id_seq", "root_switch_id_seq", "disk_fs_id_seq"];

const LIVE_STATE_TABLES = new Set(["live_cycle", "live_nodes"]);

/** Expected runtime table grants for a given compatible schema version. */
export function runtimeTablePrivilegesFor(schemaVersion: number): Record<string, readonly string[]> {
  if (schemaVersion >= LIVE_STATE_SCHEMA_VERSION) return runtimeTablePrivileges;
  return Object.fromEntries(Object.entries(runtimeTablePrivileges).filter(([table]) => !LIVE_STATE_TABLES.has(table)));
}
