import { isIP } from 'node:net';
import type { Timer } from '../clock.js';
import type { ContainerState } from '../engine/engine.js';
import { NAME_PATTERN } from '../engine/spec.js';
import {
  GATEWAY_HEADER,
  GATEWAY_NO_ROUTE,
  PROBE_PREFIX,
  isRoutePath,
  type GatewaySettings,
} from './config.js';
import { GatewayError, invalidConfig } from './errors.js';

/** What one HTTP request through the probe listener gave. */
export type ProbeAnswer =
  | {
      kind: 'answer';
      status: number;
      /** The value of `GATEWAY_HEADER` when the gateway answered itself, otherwise `null`. */
      gateway: string | null;
    }
  | { kind: 'failed'; reason: 'timeout' | 'connection' };

/** Sends one GET request. Throws only when `signal` aborts. */
export type HttpGet = (
  url: string,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<ProbeAnswer>;

/** The default `HttpGet`. It never follows redirects and never reads the body, which is the service's untrusted text. */
export const fetchGet: HttpGet = async (url, { signal, timeoutMs }) => {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    });
    await response.body?.cancel().catch(() => {});
    return {
      kind: 'answer',
      status: response.status,
      gateway: response.headers.get(GATEWAY_HEADER),
    };
  } catch {
    signal.throwIfAborted();
    return { kind: 'failed', reason: timeout.aborted ? 'timeout' : 'connection' };
  }
};

/** A container's state, as `ContainerEngine.inspectContainer` reports it. */
export interface RunState {
  state: ContainerState;
  exitCode: number | null;
  restartCount: number;
}

/** A service with a port, probed through the gateway. */
export interface HttpCheck {
  release: string;
  service: string;
  /** Health path. With it, the service must answer 2xx or 3xx; without it, any answer of the service is enough. */
  health?: string;
}

/** A service without a port: it must keep running. */
export interface RunningCheck {
  service: string;
  /** Reads the container's state. It should stop when `signal` aborts; the probe stops waiting for it anyway. */
  inspect: (signal: AbortSignal) => Promise<RunState>;
}

/** The last thing a failed probe saw. */
export type LastResult =
  | { kind: 'status'; status: number }
  | {
      kind: 'connection';
      error: 'gateway_unreachable' | 'timeout' | 'no_route' | 'service_unreachable';
    }
  | { kind: 'stopped'; state: ContainerState; exitCode: number | null }
  | { kind: 'restarted' }
  /** Docker did not report the container's state before the time limit. */
  | { kind: 'no_state' }
  | { kind: 'none' };

export type ProbeResult =
  | { healthy: true; service: string; elapsedMs: number }
  | { healthy: false; service: string; elapsedMs: number; last: LastResult; message: string };

export interface ProberOptions {
  settings: Pick<GatewaySettings, 'controlAddress' | 'probePort'>;
  timer: Timer;
  get?: HttpGet;
  /** Total time limit of one probe. */
  limitMs?: number;
  /** Pause between attempts. */
  intervalMs?: number;
  /** Time limit of one request. */
  attemptTimeoutMs?: number;
  /** How long a service without a port must keep running. */
  runningMs?: number;
}

export const PROBE_DEFAULTS = Object.freeze({
  limitMs: 60_000,
  intervalMs: 1_000,
  attemptTimeoutMs: 5_000,
  runningMs: 10_000,
});

/**
 * Checks a release before it receives traffic. HTTP probes go through the gateway's probe listener, the same path as
 * real traffic, and are repeated until the service is healthy or the time limit is reached. Results use fixed texts
 * and declared names: nothing the service sent is repeated.
 */
export class Prober {
  readonly #base: string;
  readonly #timer: Timer;
  readonly #get: HttpGet;
  readonly #limitMs: number;
  readonly #intervalMs: number;
  readonly #attemptTimeoutMs: number;
  readonly #runningMs: number;

  constructor(options: ProberOptions) {
    const { controlAddress, probePort } = options.settings;
    const host = isIP(controlAddress) === 6 ? `[${controlAddress}]` : controlAddress;
    this.#base = `http://${host}:${probePort}${PROBE_PREFIX}`;
    this.#timer = options.timer;
    this.#get = options.get ?? fetchGet;
    this.#limitMs = options.limitMs ?? PROBE_DEFAULTS.limitMs;
    this.#intervalMs = options.intervalMs ?? PROBE_DEFAULTS.intervalMs;
    this.#attemptTimeoutMs = options.attemptTimeoutMs ?? PROBE_DEFAULTS.attemptTimeoutMs;
    this.#runningMs = options.runningMs ?? PROBE_DEFAULTS.runningMs;
  }

  /** Probes a service that has a port. The gateway must have its probe target. */
  async http(
    check: HttpCheck,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<ProbeResult> {
    if (!NAME_PATTERN.test(check.release) || !NAME_PATTERN.test(check.service)) {
      throw invalidConfig('A probe names a release or service that is not valid.');
    }
    if (check.health !== undefined && !isRoutePath(check.health)) {
      throw invalidConfig('The health path is not valid.');
    }
    const url = `${this.#base}/${check.release}/${check.service}${check.health ?? '/'}`;
    const started = this.#now();
    const deadline = started + this.#limitMs;
    let last: LastResult = { kind: 'none' };
    for (;;) {
      signal.throwIfAborted();
      const remaining = deadline - this.#now();
      if (remaining <= 0) break;
      const answer = await this.#attempt(url, Math.min(this.#attemptTimeoutMs, remaining), signal);
      if (this.#now() > deadline) {
        // An answer after the limit does not count.
        last = { kind: 'connection', error: 'timeout' };
        break;
      }
      if (answer.kind === 'failed') {
        last = {
          kind: 'connection',
          error: answer.reason === 'timeout' ? 'timeout' : 'gateway_unreachable',
        };
      } else if (answer.gateway !== null) {
        last = {
          kind: 'connection',
          error: answer.gateway === GATEWAY_NO_ROUTE ? 'no_route' : 'service_unreachable',
        };
      } else if (check.health === undefined || (answer.status >= 200 && answer.status < 400)) {
        return { healthy: true, service: check.service, elapsedMs: this.#now() - started };
      } else {
        last = { kind: 'status', status: answer.status };
      }
      const wait = Math.min(this.#intervalMs, deadline - this.#now());
      if (wait <= 0) break;
      await this.#timer.sleep(wait, signal);
    }
    return this.#unhealthy(check.service, started, last);
  }

  /**
   * One request, limited to `timeoutMs` by the injected timer whether or not `get` keeps to it. When the time runs
   * out first, the request is cancelled through its signal and counts as a timeout.
   */
  async #attempt(url: string, timeoutMs: number, signal: AbortSignal): Promise<ProbeAnswer> {
    const attempt = new AbortController();
    const forward = (): void => attempt.abort(signal.reason);
    signal.addEventListener('abort', forward, { once: true });
    try {
      const timedOut = this.#timer.sleep(timeoutMs, attempt.signal).then(
        (): ProbeAnswer => ({ kind: 'failed', reason: 'timeout' }),
        (): ProbeAnswer => ({ kind: 'failed', reason: 'timeout' }),
      );
      const answer = await Promise.race([
        this.#get(url, { signal: attempt.signal, timeoutMs }),
        timedOut,
      ]).catch((error: unknown) => {
        signal.throwIfAborted();
        throw error;
      });
      signal.throwIfAborted();
      return answer;
    } finally {
      signal.removeEventListener('abort', forward);
      // Ends the request or the timeout, whichever is still waiting.
      attempt.abort(new GatewayError('GATEWAY_STOPPED', 'The probe attempt ended.'));
    }
  }

  /**
   * Probes a service without a port: it passes once it has kept running, without restarts, for `runningMs`. The time
   * counts from when the first report of a running container arrived, up to when the last report was asked for, so a
   * slow answer from Docker never shortens it. Every report must arrive within the total time limit.
   */
  async running(
    check: RunningCheck,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<ProbeResult> {
    if (!NAME_PATTERN.test(check.service)) {
      throw invalidConfig('A probe names a service that is not valid.');
    }
    const started = this.#now();
    const deadline = started + this.#limitMs;
    let first: { at: number; restarts: number } | undefined;
    for (;;) {
      signal.throwIfAborted();
      const asked = this.#now();
      const current = await this.#inspect(check, deadline, signal);
      if (current === undefined)
        return this.#unhealthy(check.service, started, { kind: 'no_state' });
      if (current.state !== 'running') {
        const last: LastResult = {
          kind: 'stopped',
          state: current.state,
          exitCode: current.exitCode,
        };
        return this.#unhealthy(check.service, started, last);
      }
      if (first === undefined) {
        first = { at: this.#now(), restarts: current.restartCount };
      } else if (current.restartCount !== first.restarts) {
        return this.#unhealthy(check.service, started, { kind: 'restarted' });
      }
      if (asked - first.at >= this.#runningMs) {
        return { healthy: true, service: check.service, elapsedMs: this.#now() - started };
      }
      // The next report is asked for after the pause, or as soon as the service has run long enough.
      const wait = Math.max(
        0,
        Math.min(this.#intervalMs, first.at + this.#runningMs - this.#now()),
      );
      if (this.#now() + wait >= deadline) {
        return this.#unhealthy(check.service, started, { kind: 'none' });
      }
      if (wait > 0) await this.#timer.sleep(wait, signal);
    }
  }

  /**
   * One inspection, limited to the time left before `deadline`. Returns undefined when it does not answer in time;
   * the inspection is then cancelled through its signal.
   */
  async #inspect(
    check: RunningCheck,
    deadline: number,
    signal: AbortSignal,
  ): Promise<RunState | undefined> {
    const remaining = deadline - this.#now();
    if (remaining <= 0) return undefined;
    const attempt = new AbortController();
    const forward = (): void => attempt.abort(signal.reason);
    signal.addEventListener('abort', forward, { once: true });
    try {
      const timedOut = this.#timer.sleep(remaining, attempt.signal).then(
        () => undefined,
        () => undefined,
      );
      const result = await Promise.race([check.inspect(attempt.signal), timedOut]).catch(
        (error: unknown) => {
          signal.throwIfAborted();
          throw error;
        },
      );
      signal.throwIfAborted();
      // A report that arrives after the limit does not count.
      if (result === undefined || this.#now() > deadline) return undefined;
      return result;
    } finally {
      signal.removeEventListener('abort', forward);
      // Ends the inspection or the timeout, whichever is still waiting.
      attempt.abort(new GatewayError('GATEWAY_STOPPED', 'The probe ended.'));
    }
  }

  #unhealthy(service: string, started: number, last: LastResult): ProbeResult {
    return {
      healthy: false,
      service,
      elapsedMs: this.#now() - started,
      last,
      message: describeFailure(last, this.#limitMs, this.#runningMs),
    };
  }

  #now(): number {
    return this.#timer.now().getTime();
  }
}

const CONNECTION_TEXT: Record<Extract<LastResult, { kind: 'connection' }>['error'], string> = {
  gateway_unreachable: 'the probe could not reach the gateway',
  timeout: 'no answer in time',
  no_route: 'the gateway has no route to the service',
  service_unreachable: 'the gateway could not connect to the service',
};

function seconds(ms: number): string {
  const value = Math.round(ms / 100) / 10;
  return `${value} second${value === 1 ? '' : 's'}`;
}

/**
 * Fixed text with the state Docker reports and numbers. The service is named by the result's `service` field, never in
 * the text.
 */
export function describeFailure(last: LastResult, limitMs: number, runningMs: number): string {
  const running = seconds(runningMs);
  switch (last.kind) {
    case 'stopped': {
      const code = last.exitCode === null ? '' : `, exit code ${last.exitCode}`;
      return `The service stopped (${last.state}${code}) before it had run for ${running}.`;
    }
    case 'restarted':
      return `The service restarted before it had run for ${running}.`;
    case 'no_state':
      return `Docker did not report the state of the service within ${seconds(limitMs)}.`;
    case 'status':
      return `The service did not become healthy within ${seconds(limitMs)}. Last answer: HTTP ${last.status}.`;
    case 'connection':
      return `The service did not become healthy within ${seconds(limitMs)}. Last attempt: ${CONNECTION_TEXT[last.error]}.`;
    case 'none':
      return `The service could not be checked within ${seconds(limitMs)}.`;
  }
}
