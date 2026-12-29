export interface Migration {
  /** Numbered from 1 without gaps. Stored in `PRAGMA user_version` once applied. */
  version: number;
  name: string;
  sql: string;
  /** Columns to add before `sql` runs, unless the table has them already. */
  columns?: readonly { table: string; name: string; definition: string }[];
}

/** Never edit an applied migration: add a new one with the next number. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
      CREATE TABLE tokens (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('read', 'deploy')),
        hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX tokens_active_name ON tokens (name) WHERE revoked_at IS NULL;

      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        time TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('api', 'cli')),
        token_name TEXT,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'accepted', 'denied', 'failed')),
        status INTEGER,
        input TEXT
      ) STRICT;
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

      CREATE TABLE operations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
        error_code TEXT,
        error_message TEXT,
        result TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX operations_unfinished ON operations (status)
        WHERE status IN ('queued', 'running');
    `,
  },
  {
    version: 2,
    name: 'sources',
    sql: `
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX sources_last_used ON sources (last_used_at);
    `,
  },
  {
    version: 3,
    name: 'gateway routing',
    sql: `
      -- A private port belongs to its app until the app is deleted.
      CREATE TABLE app_ports (
        app TEXT PRIMARY KEY,
        port INTEGER NOT NULL UNIQUE CHECK (port BETWEEN 1 AND 65535),
        assigned_at TEXT NOT NULL
      ) STRICT;

      -- The routes the gateway serves now. A stopped app keeps its port and has none.
      CREATE TABLE gateway_routes (
        app TEXT NOT NULL REFERENCES app_ports (app) ON DELETE CASCADE,
        path TEXT NOT NULL,
        upstream_release TEXT NOT NULL,
        upstream_service TEXT NOT NULL,
        upstream_port INTEGER NOT NULL CHECK (upstream_port BETWEEN 1 AND 65535),
        upstream_network TEXT NOT NULL,
        PRIMARY KEY (app, path)
      ) STRICT;
    `,
  },
  {
    version: 4,
    name: 'installation',
    sql: `
      -- One row: the id in the labels of every Docker object of this installation. Set at the first start, never changed.
      CREATE TABLE installation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        instance_id TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 5,
    name: 'builds',
    sql: `
      CREATE TABLE builds (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL UNIQUE,
        app TEXT NOT NULL,
        release TEXT NOT NULL,
        service TEXT NOT NULL,
        source_id TEXT NOT NULL,
        context TEXT NOT NULL,
        dockerfile TEXT NOT NULL,
        image TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        image_id TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        failure TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX builds_unfinished ON builds (status, seq)
        WHERE status IN ('queued', 'running');
      CREATE INDEX builds_release ON builds (app, release);

      CREATE TABLE build_logs (
        build_id TEXT PRIMARY KEY REFERENCES builds (id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        omitted_bytes INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 6,
    name: 'apps and releases',
    sql: `
      -- 'stopped' is also the state of an app that has no live release yet.
      CREATE TABLE apps (
        name TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('running', 'stopped', 'deleting')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- Release names come from the id, which AUTOINCREMENT never gives out twice, not even after a deletion.
      CREATE TABLE releases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app TEXT NOT NULL REFERENCES apps (name),
        state TEXT NOT NULL CHECK (state IN
          ('building', 'starting', 'probing', 'switching', 'live', 'retired', 'failed')),
        source_id TEXT NOT NULL,
        rollback_of INTEGER,
        services TEXT NOT NULL,
        images TEXT NOT NULL DEFAULT '{}',
        network_id TEXT,
        containers TEXT NOT NULL DEFAULT '{}',
        -- Memory its containers may use. Counted against the budget until they are stopped or removed.
        reserved_mib INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        failure TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX releases_app ON releases (app, id);
      CREATE UNIQUE INDEX releases_live ON releases (app) WHERE state = 'live';
      CREATE UNIQUE INDEX releases_unfinished ON releases (app)
        WHERE state IN ('building', 'starting', 'probing', 'switching');
    `,
  },
  {
    version: 7,
    name: 'checked releases and image digests',
    // Some databases of version 6 have both columns: for a while, that migration made them itself.
    columns: [
      // 1 once the network and containers of the release passed their checks. Recording others sets it back to 0. When the
      // column is new, nothing says whether they did, so they start at 0 and the server checks them again.
      { table: 'releases', name: 'checked', definition: 'INTEGER NOT NULL DEFAULT 0' },
      // The digest of the image's manifest: the id Docker gives the image in its containerd image store.
      { table: 'builds', name: 'image_digest', definition: 'TEXT' },
    ],
    sql: '',
  },
  {
    version: 8,
    name: 'owner and panel',
    sql: `
      -- SQLite cannot change a CHECK, so the table is made again with 'panel' as a source. The records keep their ids.
      DROP TRIGGER audit_log_no_update;
      DROP TRIGGER audit_log_no_delete;
      ALTER TABLE audit_log RENAME TO audit_log_7;
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        time TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('api', 'cli', 'panel')),
        token_name TEXT,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'accepted', 'denied', 'failed')),
        status INTEGER,
        input TEXT
      ) STRICT;
      INSERT INTO audit_log (id, time, source, token_name, action, target, outcome, status, input)
        SELECT id, time, source, token_name, action, target, outcome, status, input FROM audit_log_7;
      DROP TABLE audit_log_7;
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

      -- One row each: the owner's password and the setup code that was not used yet. Only hashes.
      CREATE TABLE owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        password_set_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE owner_setup_code (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE owner_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      ) STRICT;

      -- Wrong passwords and wrong codes of each address, counted apart. In the database, because the admin CLI clears them.
      CREATE TABLE owner_attempts (
        kind TEXT NOT NULL CHECK (kind IN ('password', 'code')),
        address TEXT NOT NULL,
        failures INTEGER NOT NULL,
        last_failed_at TEXT NOT NULL,
        PRIMARY KEY (kind, address)
      ) STRICT;
    `,
  },
];
