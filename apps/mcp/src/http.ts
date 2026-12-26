import { Agent, request as httpRequest, type ClientRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { ClientError } from './errors.js';

/** Where the API answers. */
export interface Endpoint {
  url: string;
  /**
   * Opens, checks and keeps the connections of a tunnel. Without it, each request has a connection of its own: a server
   * may close an idle one while a request is sent on it, and nobody could tell whether that request arrived.
   */
  agent?: Agent;
}

export interface Answer {
  status: number;
  body: string;
}

/** Largest answer that is read. The logs of an app with five services take a few MiB. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

export interface OpenRequest {
  /** For the body. End it, also when there is none. */
  request: ClientRequest;
  /** Rejects with the error of the connection. One of the system can quote the address, so it must not be shown. */
  answered: Promise<Answer>;
  /** Whether the server may have received the request. */
  mayHaveArrived(): boolean;
}

/** Starts a request. Redirects are not followed, so the token goes to this endpoint only. */
export function openRequest(
  endpoint: Endpoint,
  options: Pick<RequestOptions, 'method' | 'path' | 'headers' | 'signal'>,
): OpenRequest {
  const send = endpoint.url.startsWith('https:') ? httpsRequest : httpRequest;
  const request = send(endpoint.url, { ...options, agent: endpoint.agent ?? false });
  let mayHaveArrived = false;
  request.on('socket', (socket) => {
    // The agent only hands out connections that the server has already answered on.
    if (endpoint.agent !== undefined) mayHaveArrived = true;
    else socket.once('connect', () => (mayHaveArrived = true));
  });
  const answered = new Promise<Answer>((resolve, reject) => {
    request.on('error', reject);
    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        chunks.push(chunk);
        if (size > MAX_ANSWER_BYTES) {
          reject(new ClientError('bad_answer', 'The answer of the server is too large.'));
          request.destroy();
        }
      });
      response.on('error', reject);
      response.on('end', () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
  });
  // Whoever waits for the answer gets the error. Until then it must not end the process.
  answered.catch(() => {});
  return { request, answered, mayHaveArrived: () => mayHaveArrived };
}

/** Asks the API whether it is there, without a token. Rejects with the error of the connection. */
export async function isHealthy(endpoint: Endpoint, signal: AbortSignal): Promise<boolean> {
  const { request, answered } = askHealth(endpoint, signal);
  request.end();
  return saysHealthy(await answered);
}

/**
 * Asks the same on one new connection, before anything else uses it. True only if the API answered there and the same
 * connection can take the next request. Nothing of this request is left on it then.
 */
export async function isHealthyOver(
  connection: Duplex,
  url: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { request, answered } = askHealth({ url, agent: new OnlyConnection(connection) }, signal);
  const released = new Promise<void>((resolve) =>
    request.once('close', () => {
      // How Node takes a connection away from its agent.
      connection.emit('agentRemove');
      resolve();
    }),
  );
  request.end();
  const healthy = saysHealthy(await answered);
  // It has already ended when the answer said that the connection closes after it.
  if (!healthy || !connection.writable) return false;
  await released;
  return connection.writable && connection.readable && connection.readableLength === 0;
}

function askHealth(endpoint: Endpoint, signal: AbortSignal): OpenRequest {
  return openRequest(endpoint, { method: 'GET', path: '/healthz', signal });
}

function saysHealthy({ status, body }: Answer): boolean {
  if (status !== 200) return false;
  try {
    return (JSON.parse(body) as { status?: unknown } | null)?.status === 'ok';
  } catch {
    return false;
  }
}

/** Sends one request on a connection that is already open. */
class OnlyConnection extends Agent {
  readonly #connection: Duplex;

  constructor(connection: Duplex) {
    super({ keepAlive: true });
    this.#connection = connection;
  }

  override createConnection(): Duplex {
    return this.#connection;
  }
}
