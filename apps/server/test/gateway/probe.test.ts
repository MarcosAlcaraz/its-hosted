import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { GATEWAY_FAILED, GATEWAY_HEADER, GATEWAY_NO_ROUTE } from '../../src/gateway/config.js';
import {
  Prober,
  fetchGet,
  type HttpGet,
  type ProbeAnswer,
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

const status = (code: number): ProbeAnswer => ({ kind: 'answer', status: code, gateway: null });
const fromGateway = (code: number, marker: string): ProbeAnswer => ({
  kind: 'answer',
  status: code,
  gateway: marker,
});

function prober(timer: FakeTimer, get: HttpGet): Prober {
  return new Prober({ settings: SETTINGS, timer, get, limitMs: 30_000, intervalMs: 1_000 });
}

describe('Prober.http', () => {
  it('succeeds when the service answers 503 and then 200 within the limit, through the probe listener', async () => {
    const timer = fakeTimer({ auto: true });
    const http = scripted(timer, [status(503), status(503), status(200)]);

    const result = await prober(timer, http.get).http({
      release: 'r7',
      service: 'api',
      health: '/healthz',
    });

    expect(result).toEqual({ healthy: true, service: 'api', elapsedMs: 2_000 });
    expect(http.urls[0]).toBe('http://10.237.11.2:8480/probe/r7/api/healthz');
    expect(http.times).toEqual([0, 1_000, 2_000]);
  });

  it('fails at the limit and reports the last status', async () => {
    const timer = fakeTimer({ auto: true });
    const http = scripted(timer, [fromGateway(502, GATEWAY_FAILED), status(500)]);

    const result = await prober(timer, http.get).http({
      release: 'r7',
      service: 'api',
      health: '/healthz',
    });

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 30_000,
      last: { kind: 'status', status: 500 },
      message: 'Service api did not become healthy within 30 seconds. Last answer: HTTP 500.',
    });
    expect(http.times.at(-1)).toBeLessThan(30_000);
  });

  it.each([
    [fromGateway(502, GATEWAY_FAILED), 'the gateway could not connect to the service'],
    [fromGateway(404, GATEWAY_NO_ROUTE), 'the gateway has no route to the service'],
    [{ kind: 'failed', reason: 'connection' } as const, 'the probe could not reach the gateway'],
  ])('reports a connection error: %j', async (answer, text) => {
    const timer = fakeTimer({ auto: true });

    const result = await prober(timer, scripted(timer, [answer]).get).http({
      release: 'r7',
      service: 'web',
    });

    expect(result).toMatchObject({ healthy: false, last: { kind: 'connection' } });
    expect(result.healthy === false && result.message).toBe(
      `Service web did not become healthy within 30 seconds. Last attempt: ${text}.`,
    );
  });

  it('times out a service that never answers, within the total limit', async () => {
    const timer = fakeTimer({ auto: true });
    const http = scripted(timer, ['hang']);
    const probe = new Prober({
      settings: SETTINGS,
      timer,
      get: http.get,
      limitMs: 12_000,
      attemptTimeoutMs: 5_000,
    });

    const result = await probe.http({ release: 'r7', service: 'api', health: '/healthz' });

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 12_000,
      last: { kind: 'connection', error: 'timeout' },
    });
    expect(http.times).toEqual([0, 6_000]);
  });

  it('takes any answer of a service without a health path, but never one of the gateway', async () => {
    const timer = fakeTimer({ auto: true });
    const http = scripted(timer, [fromGateway(502, GATEWAY_FAILED), status(404)]);

    const result = await prober(timer, http.get).http({ release: 'r7', service: 'web' });

    expect(result).toEqual({ healthy: true, service: 'web', elapsedMs: 1_000 });
    expect(http.urls[0]).toBe('http://10.237.11.2:8480/probe/r7/web/');
  });

  it('refuses a health path that is not a plain path', async () => {
    const timer = fakeTimer({ auto: true });

    await expect(
      prober(timer, scripted(timer, [status(200)]).get).http({
        release: 'r7',
        service: 'web',
        health: '/../x',
      }),
    ).rejects.toMatchObject({ code: 'GATEWAY_INVALID_CONFIG' });
  });
});

describe('Prober.running (services without a port)', () => {
  function states(sequence: RunState[]): () => Promise<RunState> {
    return async () => {
      const next = sequence.length > 1 ? sequence.shift() : sequence[0];
      if (next === undefined) throw new Error('No state scripted.');
      return next;
    };
  }
  const running: RunState = { state: 'running', exitCode: null, restartCount: 0 };

  it('passes once the service has run for 10 seconds', async () => {
    const timer = fakeTimer({ auto: true });

    const result = await prober(timer, fetchGet).running({
      service: 'worker',
      inspect: states([running]),
    });

    expect(result).toEqual({ healthy: true, service: 'worker', elapsedMs: 10_000 });
  });

  it('fails when the service stops before 10 seconds', async () => {
    const timer = fakeTimer({ auto: true });
    const inspect = states([running, running, { state: 'exited', exitCode: 1, restartCount: 0 }]);

    const result = await prober(timer, fetchGet).running({ service: 'worker', inspect });

    expect(result).toMatchObject({
      healthy: false,
      elapsedMs: 2_000,
      message: 'Service worker stopped (exited, exit code 1) before it had run for 10 seconds.',
    });
  });

  it('fails when Docker restarted the service in between', async () => {
    const timer = fakeTimer({ auto: true });
    const inspect = states([running, { ...running, restartCount: 1 }]);

    const result = await prober(timer, fetchGet).running({ service: 'worker', inspect });

    expect(result).toMatchObject({ healthy: false, last: { kind: 'restarted' } });
  });
});

describe('fetchGet', () => {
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
