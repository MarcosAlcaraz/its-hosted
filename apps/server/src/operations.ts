import { randomBytes } from 'node:crypto';
import type { ErrorCode, Operation } from '@its-hosted/contracts';
import type { Clock } from './clock.js';
import { ApiError } from './errors.js';
import type { Store } from './store/store.js';
import type { OperationRecord } from './store/operations.js';

export function newOperationId(): string {
  return `op_${randomBytes(16).toString('hex')}`;
}

export function toOperation(record: OperationRecord): Operation {
  const operation: Operation = {
    id: record.id,
    kind: record.kind,
    target: record.target,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (record.status === 'failed') {
    operation.error = {
      code: record.errorCode ?? 'internal',
      message: record.errorMessage ?? 'The operation failed.',
    };
  }
  if (record.result !== undefined) operation.result = record.result;
  return operation;
}

/** A failure whose operation keeps a result, such as the last log lines of the service that failed. */
export class OperationFailedError extends ApiError {
  readonly result: unknown;

  constructor(code: ErrorCode, message: string, result: unknown) {
    super(500, code, message);
    this.name = 'OperationFailedError';
    this.result = result;
  }
}

const INTERRUPTED_MESSAGE = 'The server stopped before the operation finished.';

/**
 * Long work. `signal` aborts when the server stops: the work must then end soon, because the
 * server keeps its data directory until all work has ended.
 */
export type OperationWork = (signal: AbortSignal) => Promise<unknown>;

/** Called with an error that is not an `ApiError`. Log only `describeError(error)`. */
export type UnexpectedErrorHandler = (error: unknown, operationId: string) => void;

/**
 * Runs long work in the background and keeps its state in the store, so a client can read the
 * result after reconnecting. The work's result must not contain secret values.
 *
 * `start` may run inside a store transaction, such as `reply.audited`: the work only begins once
 * the operation is committed, so a rolled-back operation never runs.
 */
export class OperationRunner {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #onUnexpectedError: UnexpectedErrorHandler;
  readonly #active = new Set<Promise<void>>();
  readonly #stopping = new AbortController();

  constructor(store: Store, clock: Clock, onUnexpectedError: UnexpectedErrorHandler = () => {}) {
    this.#store = store;
    this.#clock = clock;
    this.#onUnexpectedError = onUnexpectedError;
  }

  get(id: string): Operation | undefined {
    const record = this.#store.operations.get(id);
    return record === undefined ? undefined : toOperation(record);
  }

  /** Marks what the previous process left unfinished as failed with `interrupted`. */
  interruptUnfinished(): number {
    return this.#store.operations.interruptUnfinished(this.#now());
  }

  /** Stores a queued operation and starts `work`. `done` settles when the work has finished. */
  start(
    input: { kind: string; target: string; createdBy: string | null },
    work: OperationWork,
  ): { operation: Operation; done: Promise<void> } {
    if (this.#stopping.signal.aborted) throw new Error('The server is stopping.');
    const id = newOperationId();
    this.#store.operations.insert({ id, ...input, createdAt: this.#now() });
    const operation = this.get(id);
    if (operation === undefined) throw new Error(`Operation ${id} was not stored.`);
    return { operation, done: this.#launch(id, work) };
  }

  /**
   * Runs an operation that another process stored as `queued`, such as the admin CLI. Nothing runs if it is no longer
   * queued, because that process withdrew it.
   */
  adopt(id: string, work: OperationWork): Promise<void> {
    if (this.#stopping.signal.aborted) return Promise.resolve();
    return this.#launch(id, work);
  }

  #launch(id: string, work: OperationWork): Promise<void> {
    const done = this.#run(id, work).finally(() => this.#active.delete(done));
    this.#active.add(done);
    return done;
  }

  /** Asks the running work to stop and waits until all of it has. No new work can start. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    await Promise.all(this.#active);
  }

  async #run(id: string, work: OperationWork): Promise<void> {
    // Store transactions are synchronous, so by now the insert is either committed or rolled back.
    await Promise.resolve();
    if (this.#store.operations.get(id) === undefined) return;
    try {
      this.#stopping.signal.throwIfAborted();
      if (!this.#store.operations.claim(id, this.#now())) return;
      const result = await work(this.#stopping.signal);
      this.#store.operations.update(id, {
        status: 'succeeded',
        updatedAt: this.#now(),
        ...(result === undefined ? {} : { result }),
      });
    } catch (error) {
      const known = error instanceof ApiError;
      const interrupted = !known && this.#stopping.signal.aborted;
      if (!known && !interrupted) this.#onUnexpectedError(error, id);
      try {
        this.#store.operations.update(id, {
          status: 'failed',
          updatedAt: this.#now(),
          ...(interrupted
            ? { errorCode: 'interrupted', errorMessage: INTERRUPTED_MESSAGE }
            : {
                errorCode: known ? error.code : 'internal',
                errorMessage: known ? error.message : 'The operation failed.',
              }),
          ...(error instanceof OperationFailedError ? { result: error.result } : {}),
        });
      } catch (storeError) {
        this.#onUnexpectedError(storeError, id);
      }
    }
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}
