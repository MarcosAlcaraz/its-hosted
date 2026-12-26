import { createServer, type IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerContainerEngine, generateInstanceId } from '../../src/engine/index.js';
import { GATEWAY_FAILED, GATEWAY_HEADER, GATEWAY_NO_ROUTE } from '../../src/gateway/config.js';
import {
  Prober,
  fetchGet,
  type HttpGet,
  type ProbeAnswer,
  type ProbeResult,
  type RunState,
} from '../../src/gateway/probe.js';
import { fakeTimer, type FakeTimer } from '../helpers.js';
import { SETTINGS } from './settings.js';

interface Scripted {
  get: HttpGet;
  urls: string[];
  /** Time of each request, in milliseconds since the start. */
  times: number[];
}

/** Answers in order; the last answer repeats. A `hang` attempt lasts until its time limit. */
function scripted(timer: FakeTimer, answers: (ProbeAnswer | 'hang')[]): Scripted {
  const start = timer.now().getTime();
  const urls: string[] = [];
  const times: number[] = [];
  const get: HttpGet = async (url, { timeoutMs }) => {
    urls.push(url);
    times.push(timer.now().getTime() - start);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined) throw new Error('No answer scripted.');
    if (answer === 'hang') {
      await timer.sleep(timeoutMs);
      return { kind: 'failed', reason: 'timeout' };
    }
    return answer;
  };
  return { get, urls, times };
}

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const status = (code: number): ProbeAnswer => ({ kind: 'answer', status: code, gateway: null });
const fromGateway = (code: number, marker: string): ProbeAnswer => ({
  kind: 'answer',
  status: code,
  gateway: marker,
});

function prober(timer: FakeTimer, get: HttpGet): Prober {
  return new Prober({ settings: SETTINGS, timer, get, limitMs: 30_000, intervalMs: 1_000 });
}

/** Lets the probe run, moving the fake time forward whenever it waits. */
async function drive<T>(timer: FakeTimer, promise: Promise<T>, stepMs = 500): Promise<T> {
  let settled = false;
  void promise.finally(() => (settled = true)).catch(() => {});
  for (let guard = 0; guard < 10_000; guard++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (settled) return promise;
    timer.advance(stepMs);
  }
  throw new Error('The probe never ended.');
}

describe('Prober.http', () => {
  it('succeeds when the service answers 503 and then 200 within the limit, through the probe listener', async () => {
    const timer = fakeTimer();
    const http = scripted(timer, [status(503), status(503), status(200)]);

    const result = await drive(
      timer,
      prober(timer, http.get).http({ release: 'r7', service: 'api', health: '/healthz' }),
    );

    expect(result).toEqual({ healthy: true, service: 'api', elapsedMs: 2_000 });
    expect(http.urls[0]).toBe('http://10.237.11.2:8480/probe/r7/api/healthz');
    expect(http.times).toEqual([0, 1_000, 2_000]);
  });

  it('fails at the limit and reports the last status', async () => {
    const timer = fakeTimer();
    const http = scripted(timer, [fromGateway(502, GATEWAY_FAILED), status(500)]);

    const result = await drive(
      timer,
      prober(timer, http.get).http({ release: 'r7', service: 'api', health: '/healthz' }),
    );

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 30_000,
      last: { kind: 'status', status: 500 },
      message: 'The service did not become healthy within 30 seconds. Last answer: HTTP 500.',
    });
    expect(http.times.at(-1)).toBeLessThan(30_000);
  });

  it.each([
    [fromGateway(502, GATEWAY_FAILED), 'the gateway could not connect to the service'],
    [fromGateway(404, GATEWAY_NO_ROUTE), 'the gateway has no route to the service'],
    [{ kind: 'failed', reason: 'connection' } as const, 'the probe could not reach the gateway'],
  ])('reports a connection error: %j', async (answer, text) => {
    const timer = fakeTimer();

    const result = await drive(
      timer,
      prober(timer, scripted(timer, [answer]).get).http({ release: 'r7', service: 'web' }),
    );

    expect(result).toMatchObject({ healthy: false, last: { kind: 'connection' } });
    expect(result.healthy === false && result.message).toBe(
      `The service did not become healthy within 30 seconds. Last attempt: ${text}.`,
    );
  });

  it('times out a service that never answers, within the total limit', async () => {
    const timer = fakeTimer();
    const http = scripted(timer, ['hang']);
    const probe = new Prober({
      settings: SETTINGS,
      timer,
      get: http.get,
      limitMs: 12_000,
      attemptTimeoutMs: 5_000,
    });

    const result = await drive(
      timer,
      probe.http({ release: 'r7', service: 'api', health: '/healthz' }),
    );

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 12_000,
      last: { kind: 'connection', error: 'timeout' },
    });
    expect(http.times).toEqual([0, 6_000]);
  });

  it('takes any answer of a service without a health path, but never one of the gateway', async () => {
    const timer = fakeTimer();
    const http = scripted(timer, [fromGateway(502, GATEWAY_FAILED), status(404)]);

    const result = await drive(
      timer,
      prober(timer, http.get).http({ release: 'r7', service: 'web' }),
    );

    expect(result).toEqual({ healthy: true, service: 'web', elapsedMs: 1_000 });
    expect(http.urls[0]).toBe('http://10.237.11.2:8480/probe/r7/web/');
  });

  it('refuses a health path that is not a plain path, without naming the service', async () => {
    const timer = fakeTimer();

    const error = await prober(timer, scripted(timer, [status(200)]).get)
      .http({ release: 'r7', service: 'password-hunter2', health: '/../x' })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'GATEWAY_INVALID_CONFIG' });
    expect((error as Error).message).not.toContain('hunter2');
  });

  it('ends at the limit when a request never settles, and cancels each request', async () => {
    const timer = fakeTimer();
    const signals: AbortSignal[] = [];
    // Ignores its time limit and its signal: it never answers and never fails.
    const get: HttpGet = (_url, { signal }) => {
      signals.push(signal);
      return new Promise<ProbeAnswer>(() => {});
    };
    const probe = new Prober({ settings: SETTINGS, timer, get, limitMs: 12_000 });

    const result = await drive(timer, probe.http({ release: 'r7', service: 'api' }));

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 12_000,
      last: { kind: 'connection', error: 'timeout' },
    });
    // Attempts at 0 and 6 seconds, each cut off after 5 seconds.
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(timer.sleeping()).toBe(0);
  });
});

describe('Prober.running (services without a port)', () => {
  const running: RunState = { state: 'running', exitCode: null, restartCount: 0 };

  interface Inspector {
    inspect: (signal: AbortSignal) => Promise<RunState>;
    /** Time of each inspection, in milliseconds since the start. */
    times: number[];
    signals: AbortSignal[];
  }

  /** Reports the states in order; the last one repeats. A number delays that report by so many milliseconds. */
  function inspector(timer: FakeTimer, sequence: (RunState | number)[]): Inspector {
    const start = timer.now().getTime();
    const times: number[] = [];
    const signals: AbortSignal[] = [];
    const inspect = async (signal: AbortSignal): Promise<RunState> => {
      times.push(timer.now().getTime() - start);
      signals.push(signal);
      let next = sequence.length > 1 ? sequence.shift() : sequence[0];
      if (typeof next === 'number') {
        // Docker answers late, and ignores the signal.
        await timer.sleep(next);
        next = sequence.length > 1 ? sequence.shift() : sequence[0];
      }
      if (next === undefined || typeof next === 'number') throw new Error('No state scripted.');
      return next;
    };
    return { inspect, times, signals };
  }

  function probe(timer: FakeTimer, inspect: Inspector['inspect']): Promise<ProbeResult> {
    return prober(timer, fetchGet).running({ service: 'worker', inspect });
  }

  it('passes once the service has run for 10 seconds', async () => {
    const timer = fakeTimer();
    const docker = inspector(timer, [running]);

    const result = await drive(timer, probe(timer, docker.inspect));

    expect(result).toEqual({ healthy: true, service: 'worker', elapsedMs: 10_000 });
  });

  it('fails when the service stops before 10 seconds, without naming it', async () => {
    const timer = fakeTimer();
    const docker = inspector(timer, [
      running,
      running,
      { state: 'exited', exitCode: 1, restartCount: 0 },
    ]);

    const result = await drive(
      timer,
      prober(timer, fetchGet).running({ service: 'password-hunter2', inspect: docker.inspect }),
    );

    expect(result).toMatchObject({
      healthy: false,
      service: 'password-hunter2',
      elapsedMs: 2_000,
      message: 'The service stopped (exited, exit code 1) before it had run for 10 seconds.',
    });
  });

  it('fails when Docker restarted the service in between', async () => {
    const timer = fakeTimer();
    const docker = inspector(timer, [running, { ...running, restartCount: 1 }]);

    const result = await drive(timer, probe(timer, docker.inspect));

    expect(result).toMatchObject({ healthy: false, last: { kind: 'restarted' } });
  });

  it('gives up on an inspection that never answers at the total limit, and ends its request to Docker', async () => {
    const timer = fakeTimer();
    // A stand-in for the Docker API that receives the inspection and never answers it.
    let arrived!: (request: IncomingMessage) => void;
    const request = new Promise<IncomingMessage>((resolve) => (arrived = resolve));
    const base = new URL(await serve((incoming) => arrived(incoming)));
    // The engine's own Docker client, as in production, connected to the stand-in.
    vi.stubEnv('DOCKER_HOST', `tcp://${base.host}`);
    vi.stubEnv('DOCKER_CERT_PATH', '');
    const engine = new DockerContainerEngine({ instanceId: generateInstanceId() });
    vi.unstubAllEnvs();

    const result = probe(timer, (signal) => engine.inspectContainer('worker', { signal }));
    const pending = await request;
    const ended = new Promise((resolve) => pending.socket.once('close', resolve));
    expect(pending.url).toMatch(/\/containers\/worker\/json/);
    timer.advance(30_000);

    expect(await result).toMatchObject({
      healthy: false,
      elapsedMs: 30_000,
      last: { kind: 'no_state' },
      message: 'Docker did not report the state of the service within 30 seconds.',
    });
    // The client closed the connection: no request to Docker is left outstanding.
    await ended;
  });

  it('does not take a late first report as 10 seconds of running', async () => {
    const timer = fakeTimer();
    // The first report takes 11 seconds: the service may have started just before it.
    const docker = inspector(timer, [11_000, running]);

    const result = await drive(timer, probe(timer, docker.inspect));

    expect(result).toEqual({ healthy: true, service: 'worker', elapsedMs: 21_000 });
    expect(docker.times.at(-1)).toBe(21_000);
  });

  it('does not count a report that arrives after the limit', async () => {
    const timer = fakeTimer();
    const start = timer.now().getTime();
    const inspect = async (): Promise<RunState> => {
      // The report that would complete 25 seconds of running arrives after the 30-second limit.
      if (timer.now().getTime() - start >= 25_000) timer.advance(6_000);
      return running;
    };
    const slow = new Prober({ settings: SETTINGS, timer, limitMs: 30_000, runningMs: 25_000 });

    const result = await drive(timer, slow.running({ service: 'worker', inspect }));

    expect(result).toMatchObject({ healthy: false, last: { kind: 'no_state' } });
  });
});

describe('fetchGet', () => {
  it('reports the status and the gateway marker, without following redirects', async () => {
    const base = await serve((request, response) => {
      if (request.url === '/moved') response.writeHead(302, { location: '/elsewhere' }).end();
      else response.writeHead(404, { [GATEWAY_HEADER]: GATEWAY_NO_ROUTE }).end('untrusted text');
    });
    const signal = new AbortController().signal;

    expect(await fetchGet(`${base}/moved`, { signal, timeoutMs: 5_000 })).toEqual({
      kind: 'answer',
      status: 302,
      gateway: null,
    });
    expect(await fetchGet(`${base}/x`, { signal, timeoutMs: 5_000 })).toEqual({
      kind: 'answer',
      status: 404,
      gateway: GATEWAY_NO_ROUTE,
    });
  });

  it('reports a refused connection', async () => {
    const base = await serve(() => {});
    const port = new URL(base).port;
    await new Promise((resolve) => servers.pop()?.close(resolve));

    expect(
      await fetchGet(`http://127.0.0.1:${port}/`, {
        signal: new AbortController().signal,
        timeoutMs: 5_000,
      }),
    ).toEqual({ kind: 'failed', reason: 'connection' });
  });
});
