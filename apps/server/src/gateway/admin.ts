import { request } from 'node:http';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import type { CaddyConfig } from './config.js';
import { GatewayError } from './errors.js';

/** Caddy's admin API, as the gateway uses it. */
export interface GatewayAdmin {
  /** Replaces the whole running configuration in one step. */
  load(config: CaddyConfig, signal?: AbortSignal): Promise<void>;
  /** The running configuration, or `null` when Caddy started without one. */
  config(signal?: AbortSignal): Promise<unknown>;
}

export interface CaddyAdminOptions {
  /** Opens a connection to the admin API. Use `overSocket` for Caddy's Unix socket. */
  connect: () => Duplex;
  /** Time limit of each request. */
  timeoutMs?: number;
  /** The largest answer that is read. */
  maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

interface Answer {
  status: number;
  body: string;
}

/**
 * Talks to Caddy's admin API over its Unix socket. Caddy's error texts can quote the configuration, so its answers
 * are never passed on: failures are `GatewayError`s with fixed messages.
 */
export class CaddyAdminClient implements GatewayAdmin {
  readonly #connect: () => Duplex;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  /** The client for the admin API on its Unix socket. */
  static overSocket(
    socketPath: string,
    options: Omit<CaddyAdminOptions, 'connect'> = {},
  ): CaddyAdminClient {
    return new CaddyAdminClient({
      ...options,
      connect: () => createConnection({ path: socketPath }),
    });
  }

  constructor(options: CaddyAdminOptions) {
    this.#connect = options.connect;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async load(config: CaddyConfig, signal?: AbortSignal): Promise<void> {
    const { status } = await this.#send('POST', '/load', JSON.stringify(config), signal);
    if (status !== 200) {
      throw new GatewayError(
        'GATEWAY_REJECTED',
        `The gateway refused the configuration (HTTP ${status}).`,
      );
    }
  }

  async config(signal?: AbortSignal): Promise<unknown> {
    const { status, body } = await this.#send('GET', '/config/', undefined, signal);
    if (status !== 200) {
      throw new GatewayError(
        'GATEWAY_BAD_RESPONSE',
        `The gateway could not report its configuration (HTTP ${status}).`,
      );
    }
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new GatewayError(
        'GATEWAY_BAD_RESPONSE',
        'The gateway reported a configuration that is not JSON.',
      );
    }
  }

  #send(
    method: string,
    path: string,
    body: string | undefined,
    signal?: AbortSignal,
  ): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const fail = (error: unknown): void => {
        if (signal?.aborted) reject(signal.reason);
        else if (error instanceof GatewayError) reject(error);
        else
          reject(
            new GatewayError('GATEWAY_UNREACHABLE', 'The gateway admin API is not reachable.'),
          );
      };
      const req = request(
        {
          // Without an agent: one connection per request, opened by `connect`.
          createConnection: () => this.#connect(),
          method,
          path,
          // Caddy accepts `localhost` as the host of a Unix socket.
          headers: {
            host: 'localhost',
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
          },
          timeout: this.#timeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > this.#maxResponseBytes) {
              req.destroy(
                new GatewayError(
                  'GATEWAY_BAD_RESPONSE',
                  'The gateway sent an answer that is too large.',
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          response.on('error', fail);
        },
      );
      req.on('timeout', () => {
        req.destroy(
          new GatewayError('GATEWAY_UNREACHABLE', 'The gateway admin API did not answer in time.'),
        );
      });
      req.on('error', fail);
      req.end(body);
    });
  }
}
