import type { Scope } from '@its-hosted/contracts';
import type { DatabaseSync } from 'node:sqlite';

/** A token as stored. The token value itself is never stored, only its hash. */
export interface TokenRecord {
  id: number;
  name: string;
  scope: Scope;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface TokenRecordWithHash extends TokenRecord {
  hash: string;
}

interface TokenRow {
  id: number;
  name: string;
  scope: Scope;
  hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const PUBLIC_COLUMNS = 'id, name, scope, created_at, last_used_at, revoked_at';

function toRecord(row: Omit<TokenRow, 'hash'>): TokenRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export class TokenRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  hasActiveName(name: string): boolean {
    return (
      this.#db.prepare('SELECT 1 FROM tokens WHERE name = ? AND revoked_at IS NULL').get(name) !==
      undefined
    );
  }

  insert(input: { name: string; scope: Scope; hash: string; createdAt: string }): TokenRecord {
    const row = this.#db
      .prepare(
        `INSERT INTO tokens (name, scope, hash, created_at) VALUES (?, ?, ?, ?) RETURNING ${PUBLIC_COLUMNS}`,
      )
      .get(input.name, input.scope, input.hash, input.createdAt) as unknown as Omit<
      TokenRow,
      'hash'
    >;
    return toRecord(row);
  }

  findActiveByHash(hash: string): TokenRecordWithHash | undefined {
    const row = this.#db
      .prepare(`SELECT ${PUBLIC_COLUMNS}, hash FROM tokens WHERE hash = ? AND revoked_at IS NULL`)
      .get(hash) as unknown as TokenRow | undefined;
    return row === undefined ? undefined : { ...toRecord(row), hash: row.hash };
  }

  /** Any token, revoked ones too. */
  get(id: number): TokenRecord | undefined {
    const row = this.#db
      .prepare(`SELECT ${PUBLIC_COLUMNS} FROM tokens WHERE id = ?`)
      .get(id) as unknown as Omit<TokenRow, 'hash'> | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  touch(id: number, time: string): void {
    this.#db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(time, id);
  }

  list(): TokenRecord[] {
    const rows = this.#db
      .prepare(`SELECT ${PUBLIC_COLUMNS} FROM tokens ORDER BY id`)
      .all() as unknown as Omit<TokenRow, 'hash'>[];
    return rows.map(toRecord);
  }

  /** Revokes the active token with this name. Returns whether one existed. */
  revoke(name: string, time: string): boolean {
    const result = this.#db
      .prepare('UPDATE tokens SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL')
      .run(time, name);
    return Number(result.changes) > 0;
  }

  revokeById(id: number, time: string): boolean {
    const result = this.#db
      .prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(time, id);
    return Number(result.changes) > 0;
  }
}
