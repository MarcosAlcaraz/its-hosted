import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Operation } from '@its-hosted/contracts';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { CLAIM_TIMEOUT_MS } from '../../src/apps/deletion.js';
import { RECOVERY_RETRY_MAX_MS } from '../../src/apps/service.js';
import { runCli } from '../../src/cli.js';
import { loadConfig } from '../../src/config.js';
import { EngineError } from '../../src/engine/errors.js';
import { FakeContainerEngine, FakeDockerHost } from '../../src/engine/fake.js';
import { openDataStore, prepareServer, type PreparedServer } from '../../src/start.js';
import type { AuditRecord } from '../../src/store/audit.js';
import type { SystemInfo } from '../../src/system.js';
import { TokenService } from '../../src/tokens.js';
import { addSource } from '../builds/fakes.js';
import { SETTINGS } from '../gateway/settings.js';
import { fakeTimer, type FakeTimer } from '../helpers.js';
import {
  before,
  GATEWAY,
  ImageBuilder,
  MANIFEST,
  MemoryCaddy,
  never,
  ScriptedProber,
  until,
} from './harness.js';

const GIB = 1024 ** 3;
const system: SystemInfo = {
  memory: () => ({ freeBytes: 8 * GIB, totalBytes: 8 * GIB }),
  disk: () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
};

let env: NodeJS.ProcessEnv;
let dataDir: string;
let timer: FakeTimer;
let host: FakeDockerHost;
let engine: FakeContainerEngine;
let caddy: MemoryCaddy;
let builder: ImageBuilder;
let instanceId: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'its-hosted-test-'));
  env = {
    ITS_HOSTED_DATA_DIR: dataDir,
    ITS_HOSTED_GATEWAY_SOCKET: SETTINGS.adminSocket,
    ITS_HOSTED_GATEWAY_CONTAINER: GATEWAY.container,
    ITS_HOSTED_APPS_MEMORY_MIB: '4096',
  };
  timer = fakeTimer();
  const store = openDataStore(dataDir);
  instanceId = store.installation.instanceId();
  store.close();
  host = new FakeDockerHost();
  host.addContainer({ name: GATEWAY.container, addresses: GATEWAY.addresses });
  engine = new FakeContainerEngine({ instanceId, host });
  caddy = new MemoryCaddy(instanceId);
  builder = new ImageBuilder(host);
  return () => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(join(tmpdir(), `its-hosted-${instanceId}`), { recursive: true, force: true });
  };
});

/** The server process of the installation, as the command `serve` prepares it. */
async function serve(): Promise<PreparedServer> {
  const server = prepareServer(loadConfig(env), {
    engine,
    timer,
    system,
    gatewayAdmin: caddy,
    builder: () => builder,
    prober: new ScriptedProber(),
  });
  onTestFinished(() => server.close());
  await server.app.ready();
  return server;
}

async function startDeploy(server: PreparedServer, app: string): Promise<Operation> {
  const { store } = server;
  const { token } = new TokenService(store, timer).create(
    `t-${Math.random().toString(36).slice(2)}`,
    'deploy',
  );
  const source = addSource(store, join(dataDir, 'sources'), MANIFEST.replace('shop', app));
  const response = await server.app.inject({
    method: 'POST',
    url: `/v1/apps/${app}/deploy`,
    headers: { authorization: `Bearer ${token}` },
    payload: { sourceId: source.id },
  });
  expect(response.statusCode).toBe(202);
  return response.json<{ operation: Operation }>().operation;
}

async function deploy(server: PreparedServer, app: string): Promise<void> {
  const { id } = await startDeploy(server, app);
  await until(timer, () => server.store.operations.get(id)?.status === 'succeeded');
}

/** Runs the admin CLI, in a process of its own as far as the server can tell. */
async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  let code: number | undefined;
  const ended = runCli(argv, {
    env,
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    timer,
  }).then((result) => (code = result));
  await until(timer, () => code !== undefined);
  return { code: await ended, stdout, stderr };
}

/** The records of deletions, oldest first. */
function deletions(server: PreparedServer): Partial<AuditRecord>[] {
  return server.store.audit
    .list()
    .filter(({ action }) => action === 'app.delete')
    .map(({ source, target, outcome }) => ({ source, target, outcome }))
    .reverse();
}

function owned(app: string): Promise<number> {
  return Promise.all([
    engine.listContainers({ app }),
    engine.listNetworks({ app }),
    engine.listImages({ app }),
  ]).then((lists) => lists.flat().length);
}

describe('app delete', () => {
  it('deletes nothing without the exact name as confirmation', async () => {
    const server = await serve();
    await deploy(server, 'blog');
    const before = await owned('blog');

    const wrong = await cli('app', 'delete', 'blog', '--confirm', 'shop');
    expect(wrong).toMatchObject({ code: 1, stdout: '' });
    expect(wrong.stderr).toContain('Nothing was deleted.');
    const missing = await cli('app', 'delete', 'blog');
    expect(missing.code).not.toBe(0);

    expect(server.store.apps.live('blog')?.name).toBe('r1');
    expect(await owned('blog')).toBe(before);
    expect(caddy.reaches('r1', 'web', 'blog')).toBe(true);
    expect(server.store.operations.listQueued('app.delete')).toEqual([]);
    expect(deletions(server)).toEqual([{ source: 'cli', target: 'blog', outcome: 'failed' }]);
  });

  it('removes the containers, networks, images and route of the app, and keeps the record', async () => {
    const server = await serve();
    await deploy(server, 'blog');
    await deploy(server, 'blog');
    await deploy(server, 'shop');
    const shop = await owned('shop');
    const foreign = host.addContainer({ labels: { 'its-hosted.app': 'blog' } });

    const deleted = await cli('app', 'delete', 'blog', '--confirm', 'blog');

    expect(deleted).toEqual({ code: 0, stdout: '', stderr: 'Deleted app blog.\n' });
    expect(await owned('blog')).toBe(0);
    expect(server.store.apps.get('blog')).toBeUndefined();
    expect(server.store.apps.releases('blog')).toEqual([]);
    expect(server.store.builds.idsOfRelease('blog', 'r2')).toEqual([]);
    expect(server.store.routing.portOf('blog')).toBeUndefined();
    expect(server.store.apps.reservedMiB()).toBe(300);
    expect(JSON.stringify(caddy.running)).not.toContain('app-blog');
    expect(deletions(server)).toEqual([
      { source: 'cli', target: 'blog', outcome: 'accepted' },
      { source: 'cli', target: 'blog', outcome: 'succeeded' },
    ]);
    // Another app, and what this installation does not own, stay.
    expect(await owned('shop')).toBe(shop);
    expect(caddy.reaches('r3', 'web', 'shop')).toBe(true);
    expect(host.hasContainer(foreign)).toBe(true);
    // The name can be used again, for an app that shares nothing with the deleted one.
    await deploy(server, 'blog');
    expect(server.store.apps.live('blog')?.name).toBe('r4');
  });

  it('refuses an app that does not exist or is changing, without repeating an invalid name', async () => {
    const server = await serve();
    const unknown = await cli('app', 'delete', 'blog', '--confirm', 'blog');
    expect(unknown).toMatchObject({ code: 1 });
    const invalid = await cli('app', 'delete', 'Not a name', '--confirm', 'Not a name');
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).not.toContain('Not a name');
    expect(JSON.stringify(server.store.audit.list())).not.toContain('Not a name');

    builder.onBuild = never;
    const { id } = await startDeploy(server, 'blog');
    const busy = await cli('app', 'delete', 'blog', '--confirm', 'blog');
    expect(busy.code).toBe(1);
    expect(busy.stderr).toContain(id);
    expect(server.store.apps.get('blog')).toBeDefined();
  });

  it('deletes nothing, now or later, when no server is running', async () => {
    const first = await serve();
    await deploy(first, 'blog');
    await first.close();
    const started = timer.now().getTime();

    const result = await cli('app', 'delete', 'blog', '--confirm', 'blog');

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Nothing was deleted.');
    expect(timer.now().getTime() - started).toBeGreaterThanOrEqual(CLAIM_TIMEOUT_MS);
    const second = await serve();
    await until(timer, () => timer.now().getTime() > started + 2 * CLAIM_TIMEOUT_MS);
    expect(second.store.apps.live('blog')?.name).toBe('r1');
    expect(deletions(second).map(({ outcome }) => outcome)).toEqual(['accepted', 'failed']);
  });

  it('deletes nothing when Caddy keeps the traffic', async () => {
    const server = await serve();
    await deploy(server, 'blog');
    const before = await owned('blog');
    const accept = caddy.beforeLoad;
    caddy.beforeLoad = async () => {
      caddy.beforeLoad = accept;
      throw new Error('hunter2-do-not-repeat');
    };
    const result = await cli('app', 'delete', 'blog', '--confirm', 'blog');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Nothing was deleted.');
    expect(result.stderr).not.toContain('hunter2');
    expect(await owned('blog')).toBe(before);
    expect(server.store.apps.get('blog')?.state).toBe('running');
  });

  it('is finished by the server when Docker fails halfway, and then recorded', async () => {
    const server = await serve();
    await deploy(server, 'blog');
    const remove = engine.removeNetwork.bind(engine);
    engine.removeNetwork = async () => {
      throw new EngineError('engine_failed', 'Docker is busy.');
    };
    const result = await cli('app', 'delete', 'blog', '--confirm', 'blog');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('The server tries again.');
    expect(caddy.reaches('r1', 'web', 'blog')).toBe(false);
    expect(deletions(server)).toHaveLength(1);

    engine.removeNetwork = remove;
    await until(timer, () => server.store.apps.get('blog') === undefined);
    expect(await owned('blog')).toBe(0);
    expect(deletions(server).map(({ outcome }) => outcome)).toEqual(['accepted', 'succeeded']);
  });

  it('is finished however often it fails, also when the store fails at the very end', async () => {
    const server = await serve();
    await deploy(server, 'blog');
    const tries: number[] = [];
    let refuse = true;
    before(server.store.audit, 'append', ({ action, outcome }) => {
      if (action !== 'app.delete' || outcome !== 'succeeded') return;
      tries.push(timer.now().getTime());
      if (refuse) throw new Error('hunter2-do-not-repeat');
    });
    const result = await cli('app', 'delete', 'blog', '--confirm', 'blog');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('The server tries again.');

    await until(timer, () => tries.length === 8);
    expect(server.store.apps.get('blog')?.state).toBe('deleting');
    expect(server.store.apps.live('blog')?.name).toBe('r1');
    // It waits longer after each failure, up to a limit.
    const waits = tries.slice(1).map((time, index) => time - (tries[index] ?? 0));
    expect(waits[2]).toBeGreaterThan(waits[1] ?? 0);
    expect(waits.at(-1)).toBeLessThan(RECOVERY_RETRY_MAX_MS + 10_000);
    refuse = false;
    await until(timer, () => server.store.apps.get('blog') === undefined);
    expect(await owned('blog')).toBe(0);
    expect(deletions(server).map(({ outcome }) => outcome)).toEqual(['accepted', 'succeeded']);
  });
});
