import type { Clock } from '../clock.js';
import { NAME_PATTERN } from '../engine/spec.js';
import { ApiError } from '../errors.js';
import type { Store } from '../store/store.js';

/** Private ports, both ends included. */
export interface PortRange {
  first: number;
  last: number;
}

export const DEFAULT_PRIVATE_PORTS: Readonly<PortRange> = Object.freeze({
  first: 20_000,
  last: 20_099,
});

/** Below 1024 are privileged ports; each port is one published Docker port, so the range stays small. */
export const MIN_PRIVATE_PORT = 1024;
export const MAX_PRIVATE_PORTS = 1000;

export const PORT_RANGE_MESSAGE = `expected a range such as 20000-20099, between ${MIN_PRIVATE_PORT} and 65535, of at most ${MAX_PRIVATE_PORTS} ports`;

/** Reads `first-last`. Returns undefined for anything else, without saying why: the caller names the setting. */
export function parsePortRange(text: string): PortRange | undefined {
  const match = /^(\d{1,5})-(\d{1,5})$/.exec(text);
  if (match === null) return undefined;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (first < MIN_PRIVATE_PORT || last > 65_535 || first > last) return undefined;
  if (last - first + 1 > MAX_PRIVATE_PORTS) return undefined;
  return { first, last };
}

export function formatPortRange(range: PortRange): string {
  return `${range.first}-${range.last}`;
}

/**
 * Gives each app a private port that stays the same across releases. A port is stored with its app and is free for
 * another app only after the app is deleted.
 */
export class PortAllocator {
  readonly range: Readonly<PortRange>;
  readonly #store: Store;
  readonly #clock: Clock;

  constructor(store: Store, clock: Clock, range: PortRange = DEFAULT_PRIVATE_PORTS) {
    if (parsePortRange(formatPortRange(range)) === undefined) {
      throw new RangeError(`The private port range is not valid: ${PORT_RANGE_MESSAGE}.`);
    }
    this.range = Object.freeze({ ...range });
    this.#store = store;
    this.#clock = clock;
  }

  portOf(app: string): number | undefined {
    return this.#store.routing.portOf(app);
  }

  /**
   * Returns the app's port. The first time, it takes the lowest free port of the range. A port left outside the range
   * by a change of `ITS_HOSTED_PRIVATE_PORTS` is no longer published, so the app moves to a free one. When none is
   * free it fails with `no_free_port` and changes nothing.
   */
  assign(app: string): number {
    if (!NAME_PATTERN.test(app)) {
      throw new ApiError(400, 'invalid_request', 'The app name is not valid.');
    }
    return this.#store.transaction(() => {
      const current = this.#store.routing.portOf(app);
      if (current !== undefined && this.#inRange(current)) return current;
      const used = this.#store.routing.usedPorts();
      for (let port = this.range.first; port <= this.range.last; port++) {
        if (used.has(port)) continue;
        this.#store.routing.setPort(app, port, this.#clock.now().toISOString());
        return port;
      }
      throw new ApiError(
        409,
        'no_free_port',
        `Every private port in ${formatPortRange(this.range)} belongs to an app.`,
        'Delete an app you no longer need, or widen ITS_HOSTED_PRIVATE_PORTS and restart the gateway.',
      );
    });
  }

  /**
   * Moves every app whose port is outside the range to a free port in it, in one transaction. The server runs it at
   * start, before the gateway is rebuilt, because ports outside the range are no longer published. When there are not
   * enough free ports it fails with `no_free_port` and changes nothing. Returns how many apps moved.
   */
  reconcile(): number {
    return this.#store.transaction(() => {
      const outside = this.#store.routing.listPorts().filter((entry) => !this.#inRange(entry.port));
      if (outside.length === 0) return 0;
      const used = this.#store.routing.usedPorts();
      const free: number[] = [];
      for (let port = this.range.first; port <= this.range.last; port++) {
        if (!used.has(port)) free.push(port);
      }
      if (free.length < outside.length) {
        throw new ApiError(
          409,
          'no_free_port',
          `The private port range ${formatPortRange(this.range)} has fewer free ports than apps that need one.`,
          'Widen ITS_HOSTED_PRIVATE_PORTS, or delete an app you no longer need, and restart.',
        );
      }
      const time = this.#clock.now().toISOString();
      outside.forEach((entry, index) => {
        this.#store.routing.setPort(entry.app, free[index] as number, time);
      });
      return outside.length;
    });
  }

  /** Frees the port of a deleted app, together with its routes. */
  release(app: string): boolean {
    return this.#store.transaction(() => this.#store.routing.deleteApp(app));
  }

  #inRange(port: number): boolean {
    return port >= this.range.first && port <= this.range.last;
  }
}
