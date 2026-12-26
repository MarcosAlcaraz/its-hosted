import type { DatabaseSync } from 'node:sqlite';
import { generateInstanceId, isValidInstanceId } from '../engine/labels.js';

/** What identifies this installation. */
export class InstallationRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /**
   * The instance id in the labels of every Docker object this installation owns. The first call creates a random one;
   * every later call, also after a restart, returns the same id, so the server keeps finding the objects it created.
   */
  instanceId(): string {
    this.#db
      .prepare(
        'INSERT INTO installation (id, instance_id) VALUES (1, ?) ON CONFLICT (id) DO NOTHING',
      )
      .run(generateInstanceId());
    const row = this.#db.prepare('SELECT instance_id FROM installation WHERE id = 1').get() as
      { instance_id: string } | undefined;
    if (row === undefined || !isValidInstanceId(row.instance_id)) {
      throw new Error('The stored instance id is not valid.');
    }
    return row.instance_id;
  }
}
