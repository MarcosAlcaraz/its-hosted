import {
  request as httpRequest,
  type Agent,
  type ClientRequest,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { ClientError } from './errors.js';

/** Where the API answers. */
export interface Endpoint {
  url: string;
  /**
   * Opens and keeps the connections of a tunnel. Without it, each request has a connection of its own: a server may
   * close an idle one while a request is sent on it, and nobody could tell whether that request arrived.
   */
  agent?: Agent;
}

/** A connection of a tunnel, which knows whether what was written to it can have left this computer. */
export interface TunnelStream extends Duplex {
  readonly mayHaveSent: boolean;
}

function isTunnelStream(stream: Duplex): stream is TunnelStream {
  return 'mayHaveSent' in stream;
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
  let mayHaveArrived = (): boolean => false;
  request.on('socket', (socket: Duplex) => {
    if (isTunnelStream(socket)) {
      mayHaveArrived = () => socket.mayHaveSent;
    } else {
      socket.once('connect', () => (mayHaveArrived = () => true));
    }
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
  return { request, answered, mayHaveArrived: () => mayHaveArrived() };
}

/** Asks the API whether it is there, without a token. Rejects with the error of the connection. */
export async function isHealthy(endpoint: Endpoint, signal: AbortSignal): Promise<boolean> {
  const { request, answered } = openRequest(endpoint, { method: 'GET', path: '/healthz', signal });
  request.end();
  const { status, body } = await answered;
  if (status !== 200) return false;
  try {
    return (JSON.parse(body) as { status?: unknown } | null)?.status === 'ok';
  } catch {
    return false;
  }
}
