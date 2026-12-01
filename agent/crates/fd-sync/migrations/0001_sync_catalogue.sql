-- FileDeck Sync Catalogue schema for HoardDB (PostgreSQL 17, RFC 0001 §3.3 & §3.11)

CREATE TABLE IF NOT EXISTS sync_folders (
    folder_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe', 'active', 'paused')),
    next_rev BIGINT NOT NULL DEFAULT 1,
    ignore_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_folder_members (
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('send-receive', 'send-only', 'receive-only', 'drain-source', 'drain-target')),
    local_root TEXT NOT NULL,
    PRIMARY KEY (folder_id, node_id)
);

CREATE TABLE IF NOT EXISTS sync_file_revisions (
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'dir', 'symlink')),
    size_bytes BIGINT NOT NULL DEFAULT 0,
    mtime_ns BIGINT NOT NULL DEFAULT 0,
    mode_bits INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL DEFAULT '',
    rev BIGINT NOT NULL,
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    origin_node TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, path)
);

CREATE INDEX IF NOT EXISTS idx_sync_file_revisions_folder_rev
    ON sync_file_revisions (folder_id, rev);

CREATE TABLE IF NOT EXISTS sync_applied_rev (
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    applied_rev BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, node_id)
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
    id BIGSERIAL PRIMARY KEY,
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    conflict_path TEXT NOT NULL,
    winner_node TEXT NOT NULL,
    loser_node TEXT NOT NULL,
    rev BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_held_deletes (
    id BIGSERIAL PRIMARY KEY,
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    origin_node TEXT NOT NULL,
    delete_count INTEGER NOT NULL,
    folder_file_count INTEGER NOT NULL,
    paths JSONB NOT NULL,
    approved BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_drain_confirmations (
    folder_id TEXT NOT NULL REFERENCES sync_folders(folder_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    rev BIGINT NOT NULL,
    target_node TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, path, rev, target_node)
);
