import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { TokenNameSchema, type Scope } from '@its-hosted/contracts';
import type { Clock } from './clock.js';
import type { Store } from './store/store.js';
import type { TokenRecord } from './store/tokens.js';

export const TOKEN_PREFIX = 'ih_';
const TOKEN_PATTERN = /^ih_[A-Za-z0-9_-]{43}$/;

/** Who made a request. Never holds the token value. */
export interface AuthContext {
  tokenId: number;
  tokenName: string;
  scope: Scope;
}

export class TokenNameTakenError extends Error {
  override readonly name = 'TokenNameTakenError';
}

/** `ih_` followed by 32 random bytes in base64url. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** SHA-256 is enough for random values of this length; no salt or slow hash is needed. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The value of an `Authorization: Bearer <value>` header. */
export function bearerValue(header: string | undefined): string | undefined {
  return /^Bearer +(\S+) *$/i.exec(header ?? '')?.[1];
}

export class TokenService {
  readonly #store: Store;
  readonly #clock: Clock;

  constructor(store: Store, clock: Clock) {
    this.#store = store;
    this.#clock = clock;
  }

  /** Creates a token. The returned value is the only time it exists outside the client. */
  create(name: string, scope: Scope): { token: string; record: TokenRecord } {
    const validName = TokenNameSchema.parse(name);
    const token = generateToken();
    const record = this.#store.transaction(() => {
      if (this.#store.tokens.hasActiveName(validName)) {
        throw new TokenNameTakenError(`An active token named "${validName}" already exists.`);
      }
      return this.#store.tokens.insert({
        name: validName,
        scope,
        hash: hashToken(token),
        createdAt: this.#clock.now().toISOString(),
      });
    });
    return { token, record };
  }

  list(): TokenRecord[] {
    return this.#store.tokens.list();
  }

  revoke(name: string): boolean {
    return this.#store.tokens.revoke(name, this.#clock.now().toISOString());
  }

  /** Revokes this very token, whatever other token has its name now. Returns whether it was active. */
  revokeById(id: number): boolean {
    return this.#store.tokens.revokeById(id, this.#clock.now().toISOString());
  }

  /**
   * Resolves an `Authorization` header. Returns `null` for a missing, unknown or revoked token.
   * It changes nothing: call `markUsed` once the request is allowed.
   */
  authenticate(header: string | undefined): AuthContext | null {
    const token = bearerValue(header);
    if (token === undefined || !TOKEN_PATTERN.test(token)) return null;
    const hash = hashToken(token);
    const record = this.#store.tokens.findActiveByHash(hash);
    if (record === undefined) return null;
    if (!timingSafeEqual(Buffer.from(record.hash, 'hex'), Buffer.from(hash, 'hex'))) return null;
    return { tokenId: record.id, tokenName: record.name, scope: record.scope };
  }

  markUsed(auth: AuthContext): void {
    this.#store.tokens.touch(auth.tokenId, this.#clock.now().toISOString());
  }
}
