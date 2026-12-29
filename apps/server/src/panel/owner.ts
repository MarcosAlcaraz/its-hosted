import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../clock.js';
import { ApiError } from '../errors.js';
import type { AttemptKind, SessionRecord } from '../store/owner.js';
import type { Store, SyncWork } from '../store/store.js';
import { bearerValue, hashToken } from '../tokens.js';
import { scryptHasher, type PasswordHasher } from './passwords.js';
import { PasswordQueue, tooManyAttempts } from './queue.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const SETUP_CODE_MINUTES = 15;
export const SESSION_IDLE_MS = 12 * HOUR;
export const SESSION_MAX_MS = 7 * DAY;

/** Failures of one address before it has to wait. */
export const FREE_FAILURES = 5;
const FIRST_WAIT_SECONDS = 60;
const LONGEST_WAIT_SECONDS = 15 * 60;
/** Addresses without a failure for this long are forgotten. */
const FORGET_FAILURES_MS = DAY;

/** Not like a client token (`ih_`), so neither can be taken for the other. */
const SESSION_PREFIX = 'ihs_';
const SESSION_PATTERN = /^ihs_[A-Za-z0-9_-]{43}$/;

/**
 * Stores a change with the audit record of the request, in one transaction. `status` is what the request will answer.
 * The route gives `reply.audited` for it.
 */
export type RecordChange = <T>(status: number, change: SyncWork<T>) => T;

/** An owner session that a request came with. Never holds its value. */
export interface OwnerContext {
  sessionId: number;
}

export interface OwnerServiceOptions {
  /** Computes password hashes. For tests. */
  hasher?: PasswordHasher;
}

/** The one owner account: its password, the codes that set it, its sessions and the limit of attempts. */
export class OwnerService {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #hasher: PasswordHasher;
  readonly #queue = new PasswordQueue();
  /** Hash of the setup code whose password is waiting or being computed. */
  #codeInUse: string | undefined;

  constructor(store: Store, clock: Clock, options: OwnerServiceOptions = {}) {
    this.#store = store;
    this.#clock = clock;
    this.#hasher = options.hasher ?? scryptHasher;
  }

  /**
   * Makes the code that sets the password, in place of any earlier one, and ends every wait. Only the admin CLI calls it.
   * The returned value is the only time it exists outside the owner's hands.
   */
  createSetupCode(): string {
    const digits = randomBytes(16).toString('hex').toUpperCase();
    this.#store.transaction(() => {
      this.#store.owner.setSetupCode(hashToken(digits), this.#now());
      this.#store.owner.clearAllAttempts();
    });
    // Capital letters: a code pasted as the name of a token is never a valid name.
    return digits.match(/.{4}/g)!.join('-');
  }

  /** Sets the password with a setup code, ends every session and wait, and signs in. Returns the session's value. */
  async setUp(
    address: string,
    code: string,
    password: string,
    record: RecordChange,
  ): Promise<string> {
    const hash = hashToken(code.replace(/[\s-]/g, '').toUpperCase());
    // Checked before the password is computed, so a wrong code costs nothing. A right one is not subject to the wait:
    // nobody guesses 128 random bits, and wrong codes from a shared address must not keep the owner out.
    if (!this.#isSetupCode(hash)) {
      this.#refuseDuringWait('code', address);
      return this.#refuse('code', address, record);
    }
    // One request at a time for each code, so that repeating a right one cannot fill the queue. A new code always gets
    // its place, whatever is waiting: it is the way back in.
    if (this.#codeInUse === hash) throw tooManyAttempts(1);
    this.#codeInUse = hash;
    try {
      return await this.#computeAndSetUp(address, hash, password, record);
    } finally {
      // A newer code may have taken the place.
      if (this.#codeInUse === hash) this.#codeInUse = undefined;
    }
  }

  #computeAndSetUp(
    address: string,
    hash: string,
    password: string,
    record: RecordChange,
  ): Promise<string> {
    return this.#queue.run(
      async () => {
        // It may have expired or been replaced while this waited. Then nothing is computed for it.
        if (!this.#isSetupCode(hash)) return this.#refuse('code', address, record);
        const passwordHash = await this.#hasher.hash(password);
        // Again: the same can happen during the computation.
        if (!this.#isSetupCode(hash)) return this.#refuse('code', address, record);
        return record(200, () => {
          if (!this.#isSetupCode(hash)) throw wrongCode();
          this.#store.owner.deleteSetupCode();
          this.#store.owner.setPassword(passwordHash, this.#now());
          this.#store.owner.deleteSessions();
          this.#store.owner.clearAllAttempts();
          return this.#addSession();
        });
      },
      { essential: true },
    );
  }

  /** Signs in with the password. Returns the session's value. */
  async signIn(address: string, password: string, record: RecordChange): Promise<string> {
    this.#refuseDuringWait('password', address);
    return this.#queue.run(async () => {
      // Again: attempts that were ahead in the queue may have failed since.
      this.#refuseDuringWait('password', address);
      const stored = this.#store.owner.passwordHash();
      const right = stored !== undefined && (await this.#hasher.verify(password, stored));
      if (!right) return this.#refuse('password', address, record);
      return record(200, () => {
        // Never a session for a password that was replaced while this one was computed.
        if (this.#store.owner.passwordHash() !== stored) throw wrongPassword();
        this.#store.owner.clearAttempts('password', address);
        return this.#addSession();
      });
    });
  }

  /**
   * Resolves an `Authorization` header. Returns `null` for a missing, unknown or ended session. It changes nothing: call
   * `touch` once the request is allowed.
   */
  authenticate(header: string | undefined): OwnerContext | null {
    const value = bearerValue(header);
    if (value === undefined || !SESSION_PATTERN.test(value)) return null;
    const hash = hashToken(value);
    const session = this.#store.owner.sessionByHash(hash);
    if (session === undefined || !sameHash(session.hash, hash) || this.#ended(session)) return null;
    return { sessionId: session.id };
  }

  /** Marks a use of the session. Returns `false`, and changes nothing, when it has ended since it was checked. */
  touch(owner: OwnerContext): boolean {
    const session = this.#store.owner.session(owner.sessionId);
    if (session === undefined || this.#ended(session)) return false;
    this.#store.owner.touchSession(session.id, this.#now());
    return true;
  }

  signOut(owner: OwnerContext): void {
    this.#store.owner.deleteSession(owner.sessionId);
  }

  /** Starts no other password computation and waits for the running one and what it stores. */
  stop(): Promise<void> {
    return this.#queue.stop();
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }

  /** Adds a session and forgets those that have ended. */
  #addSession(): string {
    for (const session of this.#store.owner.sessions()) {
      if (this.#ended(session)) this.#store.owner.deleteSession(session.id);
    }
    const value = SESSION_PREFIX + randomBytes(32).toString('base64url');
    this.#store.owner.addSession(hashToken(value), this.#now());
    return value;
  }

  #ended(session: SessionRecord): boolean {
    return (
      this.#elapsed(session.lastUsedAt) >= SESSION_IDLE_MS ||
      this.#elapsed(session.createdAt) >= SESSION_MAX_MS
    );
  }

  #isSetupCode(hash: string): boolean {
    const stored = this.#store.owner.setupCode();
    return (
      stored !== undefined &&
      this.#elapsed(stored.createdAt) < SETUP_CODE_MINUTES * MINUTE &&
      sameHash(stored.hash, hash)
    );
  }

  /** Counts and records a wrong password or code, and refuses it. */
  #refuse(kind: AttemptKind, address: string, record: RecordChange): never {
    record(401, () => {
      const forgotten = new Date(this.#clock.now().getTime() - FORGET_FAILURES_MS);
      this.#store.owner.clearAttemptsBefore(forgotten.toISOString());
      this.#store.owner.addFailure(kind, address, this.#now());
    });
    throw kind === 'password' ? wrongPassword() : wrongCode();
  }

  #refuseDuringWait(kind: AttemptKind, address: string): void {
    const attempts = this.#store.owner.attempts(kind, address);
    if (attempts === undefined || attempts.failures < FREE_FAILURES) return;
    const wait = Math.min(
      FIRST_WAIT_SECONDS * 2 ** (attempts.failures - FREE_FAILURES),
      LONGEST_WAIT_SECONDS,
    );
    const left = wait * SECOND - Math.max(0, this.#elapsed(attempts.lastFailedAt));
    if (left > 0) throw tooManyAttempts(Math.ceil(left / SECOND));
  }

  #elapsed(since: string): number {
    return this.#clock.now().getTime() - Date.parse(since);
  }
}

function sameHash(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function wrongPassword(): ApiError {
  return new ApiError(401, 'unauthorized', 'The password is not correct.');
}

/** The same for a wrong, an expired and a used code. */
function wrongCode(): ApiError {
  return new ApiError(
    401,
    'unauthorized',
    'The code is not valid.',
    `Run "its-hosted-admin owner setup" on the server to get a new one. It works once, for ${SETUP_CODE_MINUTES} minutes.`,
  );
}
