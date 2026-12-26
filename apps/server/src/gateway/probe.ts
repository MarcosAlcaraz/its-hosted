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
import { invalidConfig } from './errors.js';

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
  inspect: () => Promise<RunState>;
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
      throw invalidConfig(`The health path of service ${check.service} is not valid.`);
    }
    const url = `${this.#base}/${check.release}/${check.service}${check.health ?? '/'}`;
    const started = this.#now();
    const deadline = started + this.#limitMs;
    let last: LastResult = { kind: 'none' };
    for (;;) {
      signal.throwIfAborted();
      const remaining = deadline - this.#now();
      if (remaining <= 0) break;
      const answer = await this.#get(url, {
        signal,
        timeoutMs: Math.min(this.#attemptTimeoutMs, remaining),
      });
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

  /** Probes a service without a port: it passes once it has kept running, without restarts, for `runningMs`. */
  async running(
    check: RunningCheck,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<ProbeResult> {
    if (!NAME_PATTERN.test(check.service)) {
      throw invalidConfig('A probe names a service that is not valid.');
    }
    const started = this.#now();
    const deadline = started + this.#limitMs;
    let restarts: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const current = await check.inspect();
      if (current.state !== 'running') {
        const last: LastResult = {
          kind: 'stopped',
          state: current.state,
          exitCode: current.exitCode,
        };
        return this.#unhealthy(check.service, started, last);
      }
      restarts ??= current.restartCount;
      if (current.restartCount !== restarts) {
        return this.#unhealthy(check.service, started, { kind: 'restarted' });
      }
      const elapsed = this.#now() - started;
      if (elapsed >= this.#runningMs) {
        return { healthy: true, service: check.service, elapsedMs: elapsed };
      }
      const wait = Math.min(this.#intervalMs, this.#runningMs - elapsed, deadline - this.#now());
      if (wait <= 0) return this.#unhealthy(check.service, started, { kind: 'none' });
      await this.#timer.sleep(wait, signal);
    }
  }

  #unhealthy(service: string, started: number, last: LastResult): ProbeResult {
    return {
      healthy: false,
      service,
      elapsedMs: this.#now() - started,
      last,
      message: describeFailure(service, last, this.#limitMs, this.#runningMs),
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

/** Fixed text with the declared service name, the state Docker reports and numbers. */
export function describeFailure(
  service: string,
  last: LastResult,
  limitMs: number,
  runningMs: number,
): string {
  const running = seconds(runningMs);
  switch (last.kind) {
    case 'stopped': {
      const code = last.exitCode === null ? '' : `, exit code ${last.exitCode}`;
      return `Service ${service} stopped (${last.state}${code}) before it had run for ${running}.`;
    }
    case 'restarted':
      return `Service ${service} restarted before it had run for ${running}.`;
    case 'status':
      return `Service ${service} did not become healthy within ${seconds(limitMs)}. Last answer: HTTP ${last.status}.`;
    case 'connection':
      return `Service ${service} did not become healthy within ${seconds(limitMs)}. Last attempt: ${CONNECTION_TEXT[last.error]}.`;
    case 'none':
      return `Service ${service} could not be checked within ${seconds(limitMs)}.`;
  }
}
