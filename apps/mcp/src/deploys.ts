import { randomBytes } from 'node:crypto';
import { PackError, type Selection } from '@its-hosted/packer';
import { ClientError } from './errors.js';
import type { ServerConnection } from './connection.js';
import { packingProblem } from './project.js';

/** Ids of uploads, which exist only in this client. The server names its operations `op_...`. */
export const DEPLOY_ID_PATTERN = /^dep_[0-9a-f]{32}$/;
/** Uploads that have ended and can still be asked for. */
const ENDED_KEPT = 20;

/** The part of a deploy that this client does: upload the project and ask the server to deploy it. */
export interface Deploy {
  readonly id: string;
  readonly app: string;
  /** Resolves with the id of the server's operation, and rejects with why there is none. */
  readonly accepted: Promise<string>;
  /** Gives up, unless the server has already been asked to deploy. */
  cancel(): void;
}

interface Entry extends Deploy {
  ended: boolean;
}

/**
 * Deploys that are being uploaded. An upload may take longer than a tool call can, so it goes on after the call has
 * returned its id, until it ends or the client stops.
 */
export class Deploys {
  readonly #connection: ServerConnection;
  readonly #entries = new Map<string, Entry>();
  readonly #stopping = new AbortController();

  constructor(connection: ServerConnection) {
    this.#connection = connection;
  }

  start(app: string, selection: Selection): Deploy {
    if (this.#stopping.signal.aborted) throw new ClientError('stopped', 'The client is stopping.');
    for (const { id, app: other, ended } of this.#entries.values()) {
      if (other === app && !ended) {
        throw new ClientError(
          'project',
          `Another deploy of ${app} is still being uploaded: ${id}. Nothing was changed.`,
          `Use app_status with operation "${id}" to see how it goes.`,
        );
      }
    }
    const cancelled = new AbortController();
    const accepted = this.#run(app, selection, cancelled.signal);
    const entry: Entry = {
      id: `dep_${randomBytes(16).toString('hex')}`,
      app,
      accepted,
      ended: false,
      cancel: () => cancelled.abort(),
    };
    this.#entries.set(entry.id, entry);
    const end = (): void => {
      entry.ended = true;
      this.#forgetOld();
    };
    accepted.then(end, end);
    return entry;
  }

  get(id: string): Deploy {
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      throw new ClientError(
        'not_found',
        'This client does not know that deploy. It may have been restarted since.',
        'Use app_status with the name of the app to see its releases.',
      );
    }
    return entry;
  }

  /** Cuts the uploads short and waits until they have ended. */
  async close(): Promise<void> {
    this.#stopping.abort();
    await Promise.allSettled([...this.#entries.values()].map(({ accepted }) => accepted));
  }

  async #run(app: string, selection: Selection, cancelled: AbortSignal): Promise<string> {
    const uploading = AbortSignal.any([cancelled, this.#stopping.signal]);
    try {
      const api = await this.#connection.api();
      if (uploading.aborted) throw new ClientError('stopped', 'The deploy was cancelled.');
      const source = await api.upload(selection, uploading);
      if (uploading.aborted) throw new ClientError('stopped', 'The deploy was cancelled.');
      // From here on only the end of the client cuts it short: the server may already have accepted it.
      const body = { sourceId: source.id };
      return (await api.change(app, 'deploy', body, this.#stopping.signal)).id;
    } catch (error) {
      throw error instanceof PackError ? packingProblem(error) : error;
    }
  }

  #forgetOld(): void {
    const ended = [...this.#entries.values()].filter((entry) => entry.ended);
    for (const { id } of ended.slice(0, -ENDED_KEPT)) this.#entries.delete(id);
  }
}
