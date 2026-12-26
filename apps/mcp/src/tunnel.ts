import { spawn, type ChildProcess } from 'node:child_process';
import { Agent, type ClientRequestArgs } from 'node:http';
import { Duplex } from 'node:stream';
import { ClientError } from './errors.js';
import { isHealthy, isHealthyOver, type Endpoint } from './http.js';
import type { SshSettings } from './profile.js';
import { EXPIRED, TimeLimit, type Timer } from './timer.js';

/** How long it may take until the API answers through the tunnel, and on each new connection. */
export const OPEN_TIMEOUT_MS = 20_000;
/** How long `ssh` gets to end by itself before it is killed. */
export const KILL_AFTER_MS = 2_000;
/** How long to wait for the last words of `ssh` after it ended: another program may keep its output open. */
const LAST_WORDS_MS = 200;
const MAX_STDERR = 16 * 1024;
/** Connections that wait for the next request. */
const IDLE_KEPT = 4;

export interface SshTarget {
  ssh: SshSettings;
  /** Port of the API on the server's 127.0.0.1. */
  apiPort: number;
}

/**
 * The arguments of `ssh` for one connection to the API and nothing else. Options come before the user's own
 * configuration, so that can add how to reach the host but not change these. No shell takes part, on either side.
 */
export function sshArguments({ ssh, apiPort }: SshTarget): string[] {
  const options = [
    // Never asks anything: the terminal belongs to the MCP client.
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    // Not through a connection that is already open, whose host key was checked by other rules.
    'ControlMaster=no',
    'ControlPath=none',
    'ExitOnForwardFailure=yes',
    'ClearAllForwardings=yes',
    'PermitLocalCommand=no',
    'RemoteCommand=none',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ConnectTimeout=10',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
    'LogLevel=ERROR',
    ...(ssh.identityFile === undefined ? [] : ['IdentitiesOnly=yes']),
  ];
  return [
    '-N',
    '-T',
    ...options.flatMap((option) => ['-o', option]),
    ...(ssh.identityFile === undefined ? [] : ['-i', ssh.identityFile]),
    ...(ssh.port === undefined ? [] : ['-p', String(ssh.port)]),
    ...(ssh.user === undefined ? [] : ['-l', ssh.user]),
    // Joins standard input and output to the port of the API. It runs nothing on the server.
    '-W',
    `127.0.0.1:${apiPort}`,
    '--',
    ssh.host,
  ];
}

export interface TunnelOptions {
  /** The program to run. */
  command: string;
  env: NodeJS.ProcessEnv;
  timer: Timer;
}

/**
 * The way to the API through the system's `ssh`. Each connection is the input and output of an `ssh` process, so there is
 * no local port that another program could connect to, or take over to receive the token. `ssh` forwards nothing before
 * it has checked the host key and logged in, and it ends when this process does.
 */
export class SshTunnel {
  readonly endpoint: Endpoint;
  readonly #timer: Timer;
  readonly #agent: StreamAgent;

  constructor(target: SshTarget, options: TunnelOptions) {
    this.#timer = options.timer;
    const url = `http://127.0.0.1:${target.apiPort}`;
    this.#agent = new StreamAgent(target, url, options);
    this.endpoint = { url, agent: this.#agent };
  }

  /**
   * Resolves once the API answered through the tunnel, asked without a token. An idle connection that has ended is
   * found here, so that the next request, which may be one that cannot be repeated, is not lost on it. If that request
   * needs another connection after all, the agent checks that one too.
   */
  async ready(signal: AbortSignal): Promise<void> {
    const limit = new TimeLimit(this.#timer, OPEN_TIMEOUT_MS);
    try {
      const waiting = AbortSignal.any([signal, limit.signal]);
      for (;;) {
        const { opened } = this.#agent;
        let healthy: boolean;
        try {
          healthy = await isHealthy(this.endpoint, waiting);
        } catch (error) {
          // A connection that was idle may have ended just now. It is gone from the agent, so the next try uses another.
          if (!waiting.aborted && this.#agent.opened === opened) continue;
          throw error;
        }
        if (!healthy) throw noApi();
        break;
      }
      // By now the connection is back among the idle ones.
      await new Promise((resolve) => setImmediate(resolve));
    } catch (error) {
      if (signal.aborted) throw new ClientError('stopped', 'The connection was cancelled.');
      if (limit.signal.aborted) throw tooSlow();
      // Anything else than a reason of `ssh` is a connection that closed without an answer.
      throw error instanceof ClientError ? error : noApi();
    } finally {
      limit.end();
    }
  }

  /** Ends every `ssh` and waits until they are gone. */
  close(): Promise<void> {
    return this.#agent.close();
  }
}

function noApi(): ClientError {
  return new ClientError(
    'unreachable',
    'SSH works, but the API does not answer through the tunnel.',
    'On the server, check that It\'s Hosted is running, that "apiPort" is its port, and that "permitopen" in authorized_keys names 127.0.0.1 and that port.',
  );
}

function tooSlow(): ClientError {
  return new ClientError(
    'ssh',
    'The SSH connection took too long.',
    'Check that the server is on and that you can log in to it with ssh by hand.',
  );
}

function stopping(): ClientError {
  return new ClientError('stopped', 'The client is stopping.');
}

/**
 * Keeps idle connections for the next request, so a call does not need to log in again. Two connections can lead to two
 * different programs on the server. So each new one is asked for the health of the API, without a token, before any
 * request gets it.
 */
class StreamAgent extends Agent {
  readonly #target: SshTarget;
  readonly #url: string;
  readonly #options: TunnelOptions;
  readonly #streams = new Set<SshStream>();
  #closed = false;
  /** How many connections were opened so far, also those that failed. */
  opened = 0;

  constructor(target: SshTarget, url: string, options: TunnelOptions) {
    super({ keepAlive: true, maxFreeSockets: IDLE_KEPT });
    this.#target = target;
    this.#url = url;
    this.#options = options;
  }

  override createConnection(
    _options: ClientRequestArgs,
    callback: (error: Error | null, stream: Duplex) => void,
  ): undefined {
    this.opened += 1;
    this.#connect().then(
      (stream) => callback(null, stream),
      // With an error, the agent does not look for a stream.
      (error: Error) => (callback as (error: Error) => void)(error),
    );
  }

  /** Opens a connection on which the API has answered. */
  async #connect(): Promise<SshStream> {
    if (this.#closed) throw stopping();
    const { command, env, timer } = this.#options;
    const child = spawn(command, sshArguments(this.#target), { env, stdio: 'pipe' });
    const stream = new SshStream(child, timer);
    this.#streams.add(stream);
    void stream.ended.then(() => this.#streams.delete(stream));
    const limit = new TimeLimit(timer, OPEN_TIMEOUT_MS);
    try {
      if (!(await isHealthyOver(stream, this.#url, limit.signal))) throw noApi();
      return stream;
    } catch (error) {
      stream.destroy();
      if (this.#closed) throw stopping();
      if (limit.signal.aborted) throw tooSlow();
      // Anything else than a reason of `ssh` is a connection that closed without an answer.
      throw error instanceof ClientError ? error : noApi();
    } finally {
      limit.end();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const streams = [...this.#streams];
    for (const stream of streams) stream.destroy();
    this.destroy();
    await Promise.all(streams.map(({ ended }) => ended));
  }
}

/** The input and output of an `ssh` process as a connection. */
class SshStream extends Duplex {
  /** Settles once the process has ended. */
  readonly ended: Promise<void>;
  readonly #child: ChildProcess;
  readonly #timer: Timer;
  #alive = true;
  #stderr = '';
  #idle: NodeJS.Timeout | undefined;

  constructor(child: ChildProcess, timer: Timer) {
    super();
    this.#child = child;
    this.#timer = timer;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) child.stdout?.pause();
    });
    // Only compared with known messages, never shown: it can hold anything the server sends.
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      this.#stderr = (this.#stderr + text).slice(0, MAX_STDERR);
    });
    // For the moments when nobody uses the connection. The next request opens another.
    this.on('error', () => {});
    // Writing to a process that has ended. Its end says more.
    child.stdin?.on('error', () => {});
    this.ended = this.#untilEnded();
  }

  async #untilEnded(): Promise<void> {
    const child = this.#child;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const started = await new Promise<boolean>((resolve) => {
      child.once('exit', () => resolve(true));
      // Also emitted when a signal could not be sent, and then the process goes on.
      child.on('error', () => child.pid === undefined && resolve(false));
    });
    this.#alive = false;
    if (this.destroyed) return;
    if (started) {
      const limit = new TimeLimit(this.#timer, LAST_WORDS_MS);
      await limit.race(closed);
      limit.end();
    }
    this.destroy(this.#explainEnd(started));
  }

  override _read(): void {
    this.#child.stdout?.resume();
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.#child.stdin?.write(chunk, () => callback());
  }

  override _final(callback: () => void): void {
    this.#child.stdin?.end(() => callback());
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    clearTimeout(this.#idle);
    void this.#kill();
    callback(error);
  }

  async #kill(): Promise<void> {
    if (!this.#alive) return;
    this.#child.kill('SIGTERM');
    const limit = new TimeLimit(this.#timer, KILL_AFTER_MS);
    if ((await limit.race(this.ended)) === EXPIRED) this.#child.kill('SIGKILL');
    limit.end();
  }

  /** Why `ssh` ended, in fixed text. */
  #explainEnd(started: boolean): ClientError {
    if (!started) {
      return new ClientError('ssh', 'The ssh program could not be started.', 'Install OpenSSH.');
    }
    const known = KNOWN_ENDS.find(({ pattern }) => pattern.test(this.#stderr));
    if (known !== undefined) return known.error();
    const code = this.#child.exitCode;
    // The connection was closed from the other side.
    if (code === 0) return noApi();
    return new ClientError(
      'ssh',
      code === null ? 'ssh was ended by a signal.' : `ssh ended with code ${code}.`,
      'Log in to the server with ssh by hand to see why.',
    );
  }

  // What the agent expects of a connection besides a stream ------------------------------------------------------------

  /** The agent sets this for an idle connection, to end it a little before the server would. */
  setTimeout(ms: number): this {
    clearTimeout(this.#idle);
    if (ms > 0) this.#idle = setTimeout(() => this.emit('timeout'), ms).unref();
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

const COMPARE_KEYS =
  'This is a decision for the person who owns the server, not for an agent. On the console of the server run ' +
  '"ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub" and compare the fingerprint with the one that ssh shows.';

function noServer(): ClientError {
  return new ClientError(
    'ssh',
    'The server could not be reached over SSH.',
    'Check "host" and "port" of the profile, that the server is on, and your network.',
  );
}

interface KnownEnd {
  pattern: RegExp;
  error: () => ClientError;
}

/** What `ssh` writes when it ends. The first match counts. */
const KNOWN_ENDS: readonly KnownEnd[] = [
  {
    pattern: /REMOTE HOST IDENTIFICATION HAS CHANGED/,
    error: () =>
      new ClientError(
        'host_key',
        'The SSH host key of the server is not the one that was recorded, so the connection was refused. No token was sent. The server was reinstalled, or something else answers in its place.',
        `${COMPARE_KEYS} Only if they are equal, remove the old key with "ssh-keygen -R <host>" and connect once by hand.`,
      ),
  },
  {
    pattern: /host key is known for|Host key verification failed|REVOKED HOST KEY/,
    error: () =>
      new ClientError(
        'host_key',
        'The SSH host key of the server is not known on this computer, so the connection was refused. No token was sent.',
        `${COMPARE_KEYS} Only if they are equal, accept the key by connecting once by hand.`,
      ),
  },
  { pattern: /stdio forwarding failed/, error: noApi },
  {
    pattern: /UNPROTECTED PRIVATE KEY FILE|Bad owner or permissions/,
    error: () =>
      new ClientError(
        'ssh',
        'ssh refuses a key or configuration file that other users can open.',
        'Run "chmod 600" on your SSH private key and on ~/.ssh/config.',
      ),
  },
  {
    pattern: /Permission denied \(|Too many authentication failures/,
    error: () =>
      new ClientError(
        'ssh',
        'The server did not accept the SSH key.',
        'Check "user" and "identityFile" of the profile, and that authorized_keys on the server has the public key. A key with a passphrase must be loaded in ssh-agent.',
      ),
  },
  {
    pattern: /Could not resolve hostname|connect to host \S+ port \d+|kex_exchange_identification/,
    error: noServer,
  },
  { pattern: /^Connection (?:closed|reset) by \S+ port \d+/m, error: noServer },
];
