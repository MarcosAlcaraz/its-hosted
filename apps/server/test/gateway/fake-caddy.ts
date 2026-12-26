import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { CaddyAdminClient, type CaddyAdminOptions } from '../../src/gateway/admin.js';

/** What the fake answers to `POST /load` instead of accepting it. */
export interface Rejection {
  status: number;
  body: string;
}

/**
 * A stand-in for Caddy's admin API. It listens on loopback TCP, because sandboxes may refuse to create Unix sockets;
 * the client only differs in how it connects. It keeps the loaded configuration like Caddy: `GET /config/`
 * returns `null` until something is loaded. Like Caddy, it refuses a host other than `localhost`.
 */
export class FakeCaddy {
  /** The running configuration. Set it to `null` to stand for a restarted Caddy. */
  config: unknown = null;
  readonly loads: unknown[] = [];
  rejection: Rejection | null = null;
  /** How many of the next loads are applied and then answered by closing the connection, as when the answer is lost. */
  dropAnswers = 0;
  /** How many of the next loads are neither applied nor answered, as when Caddy stalls. */
  stallLoads = 0;
  readonly #server: Server;
  #port = 0;
  #waiters: ((config: unknown) => void)[] = [];
  #stallWaiters: (() => void)[] = [];

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(): Promise<FakeCaddy> {
    const server = createServer();
    const caddy = new FakeCaddy(server);
    server.on('request', (request, response) => {
      void caddy.#handle(request).then((answer) => {
        if (answer === 'drop') {
          response.socket?.destroy();
          return;
        }
        response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    caddy.#port = (server.address() as { port: number }).port;
    return caddy;
  }

  /** A client for this fake. */
  client(options: Omit<CaddyAdminOptions, 'connect'> = {}): CaddyAdminClient {
    const port = this.#port;
    return new CaddyAdminClient({
      ...options,
      connect: () => createConnection({ port, host: '127.0.0.1' }),
    });
  }

  /** Resolves with the next configuration that is loaded. */
  nextLoad(): Promise<unknown> {
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** Resolves when the next stalled load has arrived. */
  nextStall(): Promise<void> {
    return new Promise((resolve) => this.#stallWaiters.push(resolve));
  }

  close(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  async #handle(request: IncomingMessage): Promise<{ status: number; body: string } | 'drop'> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.headers.host !== 'localhost') {
      return { status: 403, body: '{"error":"host not allowed"}' };
    }
    if (request.method === 'GET' && request.url === '/config/') {
      return { status: 200, body: `${JSON.stringify(this.config)}\n` };
    }
    if (request.method === 'POST' && request.url === '/load') {
      if (request.headers['content-type'] !== 'application/json') {
        return { status: 400, body: '{"error":"unacceptable content-type"}' };
      }
      if (this.stallLoads > 0) {
        this.stallLoads--;
        const waiters = this.#stallWaiters;
        this.#stallWaiters = [];
        for (const waiter of waiters) waiter();
        // Never answers; `close` ends the connection.
        return new Promise(() => {});
      }
      if (this.rejection !== null) return this.rejection;
      const config = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      this.config = config;
      this.loads.push(config);
      const waiters = this.#waiters;
      this.#waiters = [];
      for (const waiter of waiters) waiter(config);
      if (this.dropAnswers > 0) {
        this.dropAnswers--;
        return 'drop';
      }
      return { status: 200, body: '' };
    }
    return { status: 404, body: '{"error":"not found"}' };
  }
}
