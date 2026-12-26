import type { Timer } from '../clock.js';
import { newOperationId } from '../operations.js';
import type { OperationRecord } from '../store/operations.js';
import type { Store } from '../store/store.js';

/** Kind of the operation, and action in the audit log. */
export const DELETE_KIND = 'app.delete';

/** How often the CLI reads the operation. */
const POLL_MS = 500;
/** How long the CLI waits for a server to start the deletion. A running server looks for it every second. */
export const CLAIM_TIMEOUT_MS = 15_000;
/** How long the CLI waits for the deletion to end. */
export const DELETION_TIMEOUT_MS = 5 * 60_000;

const NOT_STARTED = 'No server started the deletion in time.';

/**
 * Stores the deletion of an app as a queued operation. The admin CLI runs in its own process, next to the server that
 * owns the app's containers and the gateway, so it only asks: the server does the work. Call it in the transaction
 * that checks the app and writes the audit record.
 */
export function requestDeletion(store: Store, timer: Timer, app: string): string {
  const id = newOperationId();
  store.operations.insert({
    id,
    kind: DELETE_KIND,
    target: app,
    createdBy: null,
    createdAt: timer.now().toISOString(),
  });
  return id;
}

export type DeletionOutcome =
  | { kind: 'ended'; operation: OperationRecord }
  /** No server took the operation, and now none can. */
  | { kind: 'not_started' }
  | { kind: 'still_running' };

/**
 * Waits until the server has ended the deletion. When no server starts it in time, the operation is withdrawn:
 * `onWithdrawn` runs in the same transaction, and only if no server had started it meanwhile.
 */
export async function awaitDeletion(
  store: Store,
  timer: Timer,
  id: string,
  onWithdrawn: () => void,
): Promise<DeletionOutcome> {
  const started = timer.now().getTime();
  for (;;) {
    const operation = store.operations.get(id);
    if (operation === undefined) throw new Error('The deletion is not stored.');
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      return { kind: 'ended', operation };
    }
    const waited = timer.now().getTime() - started;
    if (operation.status === 'queued' && waited >= CLAIM_TIMEOUT_MS) {
      const withdrawn = store.transaction(() => {
        const done = store.operations.withdraw(id, NOT_STARTED, timer.now().toISOString());
        if (done) onWithdrawn();
        return done;
      });
      if (withdrawn) return { kind: 'not_started' };
    }
    if (waited >= DELETION_TIMEOUT_MS) return { kind: 'still_running' };
    await timer.sleep(POLL_MS);
  }
}
