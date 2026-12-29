import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemTimer } from '../../src/clock.js';
import { loadConfig } from '../../src/config.js';
import {
  DockerContainerEngine,
  LABELS,
  serviceAlias,
  type ContainerSummary,
  type NetworkSummary,
} from '../../src/engine/index.js';
import {
  GATEWAY_HEADER,
  GATEWAY_NO_ROUTE,
  buildCaddyConfig,
  type CaddyConfig,
  type GatewaySettings,
} from '../../src/gateway/config.js';
import { PortAllocator } from '../../src/gateway/ports.js';
import { openDataStore, startServer } from '../../src/start.js';
import { checkCompose, type ComposeModel } from './compose-model.js';
import {
  APP_PORT,
  BUSYBOX,
  compose,
  docker,
  ensureImage,
  freePort,
  gatewayContainerId,
  helperAdmin,
  NODE,
  PRIVATE_BIND,
  PROJECT,
  runHelper,
  type HelperAdmin,
} from './compose-stack.docker.js';

// Runs only under `pnpm test:docker`, on a disposable engine (see test/docker/guard.ts). It starts the gateway from
// deploy/compose.yaml, as an installation would, and checks it with real Docker networking and a real Caddy.

/** The range after the change that recreates the gateway. */
const CHANGED_PORTS = { first: 20005, last: 20009 };

/** Container logs without a TTY come in frames with an 8-byte header. */
function demux(buffer: Buffer): string {
  let text = '';
  for (let offset = 0; offset + 8 <= buffer.length;) {
    const size = buffer.readUInt32BE(offset + 4);
    text += buffer.subarray(offset + 8, offset + 8 + size).toString('utf8');
    offset += 8 + size;
  }
  return text;
}

/** Prints `<target> open` or `<target> closed` for each `host:port` argument. */
const CONNECT_SCRIPT = `
const net = require('node:net');
const check = (target) => new Promise((resolve) => {
  const at = target.lastIndexOf(':');
  const socket = net.connect({ host: target.slice(0, at), port: Number(target.slice(at + 1)) });
  const done = (open) => { socket.destroy(); resolve(target + (open ? ' open' : ' closed')); };
  socket.setTimeout(3000, () => done(false));
  socket.once('connect', () => done(true));
  socket.once('error', () => done(false));
});
Promise.all(process.argv.slice(1).map(check)).then((lines) => console.log(lines.join('\\n')));
`;

/** Prints `{ status, gateway, body }` for a GET request, or `{ error }` when it gets no answer within 5 seconds. */
const GET_SCRIPT = `
const http = require('node:http');
const request = http.get(process.argv[1], (response) => {
  let body = '';
  response.setEncoding('utf8');
  response.on('data', (chunk) => (body += chunk));
  response.on('end', () => process.stdout.write(JSON.stringify({
    status: response.statusCode,
    gateway: response.headers['${GATEWAY_HEADER.toLowerCase()}'] ?? null,
    body: body.trim(),
  })));
});
request.setTimeout(5000, () => request.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
request.on('error', (error) => process.stdout.write(JSON.stringify({ error: String(error.code) })));
`;

/** A busybox web server on port 8080 that serves the files the shell command writes under /www. */
function serve(files: string): string[] {
  return ['sh', '-c', `mkdir -p /www/api && ${files} && exec httpd -f -p 8080 -h /www`];
}

/** The data directory of the server, with the instance id it stored at its first start. */
function serverData(): { dataDir: string; instanceId: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'its-hosted-gateway-'));
  const store = openDataStore(dataDir);
  try {
    return { dataDir, instanceId: store.installation.instanceId() };
  } finally {
    store.close();
  }
}

function connectResults(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [target = '', state = ''] = line.trim().split(' ');
        return [target, state];
      }),
  );
}

describe('gateway from deploy/compose.yaml', () => {
  // The objects a deploy creates carry the instance id the server stored, which the server finds again at its start.
  const { dataDir, instanceId } = serverData();
  const engine = new DockerContainerEngine({ instanceId });
  let model: ComposeModel;
  let settings: GatewaySettings;
  /** Calls the gateway's admin API. */
  let admin: HelperAdmin['request'];
  let network: NetworkSummary;
  let web: ContainerSummary;
  let api: ContainerSummary;
  let caddyId: string;
  let config: CaddyConfig;

  const shopUpstream = (service: string, port = 8080) => ({
    release: 'r1',
    service,
    port,
    network: network.id,
  });

  const shopApp = () => ({
    app: 'shop',
    port: APP_PORT,
    routes: [
      { path: '/', upstream: shopUpstream('web') },
      { path: '/api', upstream: shopUpstream('api') },
    ],
  });

  /** A GET request through the probe listener, from the control network. */
  const probe = (path: string): Promise<string> =>
    runHelper({
      script: GET_SCRIPT,
      args: [`http://${settings.controlAddress}:${settings.probePort}${path}`],
      network: `${PROJECT}_control`,
    });

  /** Caddy's container as the server finds it: by the name in its settings, holding the gateway addresses. */
  const gatewayTarget = () => ({
    container: settings.container ?? '',
    addresses: [settings.edgeAddress, settings.controlAddress],
  });

  /** What the gateway container wrote to its log. */
  async function gatewayLog(): Promise<string> {
    return demux(await docker.getContainer(caddyId).logs({ stdout: true, stderr: true }));
  }

  beforeAll(async () => {
    model = JSON.parse((await compose(['config', '--format', 'json'])).stdout) as ComposeModel;
    expect(checkCompose(model)).toEqual([]);
    const gateway = loadConfig(
      model.services['server']?.environment as Record<string, string>,
    ).gateway;
    if (gateway === null) throw new Error('The compose file does not configure the gateway.');
    settings = gateway;
    admin = helperAdmin(settings.adminSocket).request;

    await Promise.all([ensureImage(NODE), ensureImage(BUSYBOX)]);
    await compose(['up', '--detach', 'gateway']);
    caddyId = await gatewayContainerId();

    // A release with a front end and a back end, joined by the gateway as a deploy does.
    network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const base = { app: 'shop', release: 'r1', image: BUSYBOX, port: 8080 };
    web = await engine.createService({
      ...base,
      service: 'web',
      command: serve('echo web > /www/index.html && echo web-apiv2 > /www/apiv2'),
    });
    api = await engine.createService({
      ...base,
      service: 'api',
      command: serve('echo api-users > /www/api/users'),
    });
    await engine.startContainer(web.id);
    await engine.startContainer(api.id);
    // As the gateway does before it routes a release.
    await engine.attachGateway(gatewayTarget(), [{ id: network.id, app: 'shop', release: 'r1' }]);

    config = buildCaddyConfig(settings, engine.instanceId, {
      apps: [shopApp()],
      probes: [{ app: 'shop', upstream: shopUpstream('api') }],
    });
  });

  afterAll(async () => {
    const owned = await docker.listContainers({
      all: true,
      filters: { label: [`${LABELS.instance}=${engine.instanceId}`] },
    });
    for (const container of owned) await docker.getContainer(container.Id).remove({ force: true });
    await compose(['down', '--volumes', '--timeout', '1']);
    if (network !== undefined) await engine.removeNetwork(network.id);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('publishes the panel and the private ports on IPv6 loopback when that is the private bind', async () => {
    const { stdout } = await compose(['config', '--format', 'json'], { privateBind: '::1' });
    const ipv6 = JSON.parse(stdout) as ComposeModel;

    // Compose splits `::1:<port>:<port>` at the last two colons, so the address needs no brackets.
    expect(ipv6.services['gateway']?.ports?.map((port) => port.host_ip)).toEqual(
      Array<string>(6).fill('::1'),
    );
    expect(checkCompose(ipv6)).toEqual([]);
  });

  it('accepts the generated configuration and reports it back unchanged', async () => {
    expect(await admin('POST', '/load', JSON.stringify(config))).toEqual({ status: 200, body: '' });

    const running = await admin('GET', '/config/');

    expect(running.status).toBe(200);
    // Equal, so the server's periodic check does not load it again.
    expect(JSON.parse(running.body)).toEqual(config);
  });

  it('serves the private port on the private bind only and sends /api/users to the /api service with its path', async () => {
    const base = `http://${PRIVATE_BIND}:${APP_PORT}`;

    expect(settings.privateBind).toBe(PRIVATE_BIND);
    expect(await (await fetch(`${base}/api/users`)).text()).toBe('api-users\n');
    expect(await (await fetch(`${base}/`)).text()).toBe('web\n');
    // Whole segments: `/apiv2` is not below `/api`.
    expect(await (await fetch(`${base}/apiv2`)).text()).toBe('web-apiv2\n');
    await expect(fetch(`http://127.0.0.1:${APP_PORT}/`)).rejects.toThrow();
  });

  it('gives an app no answer on the published private address, while a client of the host gets one', async () => {
    const target = `http://${PRIVATE_BIND}:${APP_PORT}/`;
    // An app of another release network, created by the engine with the app policy, as any app would be.
    const other = await engine.createNetwork({ app: 'blog', release: 'b1' });
    let intruder: ContainerSummary | undefined;
    try {
      intruder = await engine.createService({
        app: 'blog',
        release: 'b1',
        service: 'intruder',
        image: NODE,
        command: ['node', '-e', GET_SCRIPT, target],
      });
      await engine.startContainer(intruder.id);
      await docker.getContainer(intruder.id).wait();
      const fromApp = demux(
        await docker.getContainer(intruder.id).logs({ stdout: true, stderr: true }),
      );

      // The authorized client: a process on the host, like a device on the LAN or the tailnet.
      expect(await (await fetch(target)).text()).toBe('web\n');
      // Closed by the gateway, or dropped by Docker: either way the app gets no answer.
      expect(JSON.parse(fromApp)).toEqual({ error: expect.any(String) });
    } finally {
      if (intruder !== undefined) await docker.getContainer(intruder.id).remove({ force: true });
      await engine.removeNetwork(other.id);
    }
  });

  it('probes a release through the control listener', async () => {
    expect(JSON.parse(await probe('/probe/r1/api/api/users'))).toEqual({
      status: 200,
      gateway: null,
      body: 'api-users',
    });
    expect(JSON.parse(await probe('/probe/r9/api/'))).toMatchObject({
      status: 404,
      gateway: GATEWAY_NO_ROUTE,
    });
  });

  it('cannot be reached from an app network on any private, probe or admin port', async () => {
    const caddy = await docker.getContainer(caddyId).inspect();
    const onRelease = caddy.NetworkSettings.Networks[network.name]?.IPAddress;
    const releaseGateway = (await docker.getNetwork(network.id).inspect()).IPAM?.Config?.[0]
      ?.Gateway;
    if (!onRelease || !releaseGateway) throw new Error('The release network has no addresses.');
    const edge = `${settings.edgeAddress}:${APP_PORT}`;
    const probe = `${settings.controlAddress}:${settings.probePort}`;
    const closed = [
      edge,
      probe,
      `${onRelease}:${APP_PORT}`,
      `${onRelease}:${settings.probePort}`,
      `${onRelease}:2019`,
      `${onRelease}:80`,
      `${onRelease}:443`,
      `${releaseGateway}:${APP_PORT}`,
    ];
    // An app container, created by the engine with the app policy, on the release network the gateway joined.
    const intruder = await engine.createService({
      app: 'shop',
      release: 'r1',
      service: 'intruder',
      image: NODE,
      command: ['node', '-e', CONNECT_SCRIPT, 'api:8080', ...closed],
    });
    await engine.startContainer(intruder.id);
    await docker.getContainer(intruder.id).wait();
    const fromApp = connectResults(
      demux(await docker.getContainer(intruder.id).logs({ stdout: true, stderr: true })),
    );

    // The check works: the app reaches its own service, and the trusted networks reach the gateway.
    expect(fromApp['api:8080']).toBe('open');
    for (const [network, target] of [
      [`${PROJECT}_edge`, edge],
      [`${PROJECT}_control`, probe],
    ] as const) {
      const output = await runHelper({ script: CONNECT_SCRIPT, args: [target], network });
      expect(connectResults(output)[target]).toBe('open');
    }
    expect(Object.fromEntries(closed.map((target) => [target, fromApp[target]]))).toEqual(
      Object.fromEntries(closed.map((target) => [target, 'closed'])),
    );
  });

  it('routes and probes a service whose app, release and service names have the longest valid length', async () => {
    const scope = { app: `app-${'a'.repeat(36)}`, release: `rel-${'r'.repeat(36)}` };
    const service = `svc-${'s'.repeat(36)}`;
    const port = APP_PORT + 1;
    const long = await engine.createNetwork(scope);
    let container: ContainerSummary | undefined;
    try {
      container = await engine.createService({
        ...scope,
        service,
        image: BUSYBOX,
        port: 8080,
        command: serve('echo long > /www/index.html'),
      });
      // The container name does not fit in one DNS label; the alias the gateway dials does.
      expect(container.name.length).toBeGreaterThan(63);
      await engine.startContainer(container.id);
      await engine.attachGateway(gatewayTarget(), [{ id: long.id, ...scope }]);
      const upstream = { release: scope.release, service, port: 8080, network: long.id };
      const withLong = buildCaddyConfig(settings, engine.instanceId, {
        apps: [shopApp(), { app: scope.app, port, routes: [{ path: '/', upstream }] }],
        probes: [{ app: scope.app, upstream }],
      });
      // The gateway dials the alias derived from the stored instance id, app, release and service.
      expect(JSON.stringify(withLong)).toContain(
        serviceAlias(engine.instanceId, scope.app, scope.release, service),
      );

      expect(await admin('POST', '/load', JSON.stringify(withLong))).toEqual({
        status: 200,
        body: '',
      });
      expect(await (await fetch(`http://${PRIVATE_BIND}:${port}/`)).text()).toBe('long\n');
      expect(JSON.parse(await probe(`/probe/${scope.release}/${service}/`))).toEqual({
        status: 200,
        gateway: null,
        body: 'long',
      });
    } finally {
      await admin('POST', '/load', JSON.stringify(config));
      await docker
        .getNetwork(long.id)
        .disconnect({ Container: caddyId, Force: true })
        .catch(() => {});
      if (container !== undefined) await docker.getContainer(container.id).remove({ force: true });
      await engine.removeNetwork(long.id);
    }
  });

  it('writes no request URI or header of a failed proxy request to the gateway log', async () => {
    // A route to a port where the service does not listen: every request fails in the reverse proxy.
    const broken = shopApp();
    broken.routes.push({ path: '/broken', upstream: shopUpstream('api', 9) });
    const failing = buildCaddyConfig(settings, engine.instanceId, { apps: [broken], probes: [] });
    const request = (secret: string) =>
      fetch(`http://${PRIVATE_BIND}:${APP_PORT}/broken/x?token=${secret}`, {
        headers: { 'x-api-key': secret },
      });
    const hidden = `sentinel-hidden-${randomBytes(8).toString('hex')}`;
    const control = `sentinel-control-${randomBytes(8).toString('hex')}`;
    try {
      expect(await admin('POST', '/load', JSON.stringify(failing))).toEqual({
        status: 200,
        body: '',
      });
      expect((await request(hidden)).status).toBe(502);

      // The same failure under Caddy's default logging, which writes the request: it shows the check reads the log,
      // and once it appears, the log of the earlier request has been written too.
      const defaultLogging: Partial<CaddyConfig> = { ...failing };
      delete defaultLogging.logging;
      expect(await admin('POST', '/load', JSON.stringify(defaultLogging))).toEqual({
        status: 200,
        body: '',
      });
      expect((await request(control)).status).toBe(502);
      let log = '';
      for (let attempt = 0; attempt < 50 && !log.includes(control); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        log = await gatewayLog();
      }

      expect(log).toContain(control);
      expect(log).not.toContain(hidden);
    } finally {
      await admin('POST', '/load', JSON.stringify(config));
    }
  });

  // Last: it recreates the gateway container.
  it('joins a recreated gateway to the release networks again at server start and serves the moved app', async () => {
    const changedPorts = `${CHANGED_PORTS.first}-${CHANGED_PORTS.last}`;
    const store = openDataStore(dataDir);
    try {
      new PortAllocator(store, systemTimer, { first: APP_PORT, last: APP_PORT + 4 }).assign('shop');
      store.routing.setRoutes('shop', shopApp().routes);
    } finally {
      store.close();
    }

    // A changed port range changes the published ports, so compose recreates the gateway container.
    await compose(['up', '--detach', 'gateway'], { privatePorts: changedPorts });
    const previous = caddyId;
    caddyId = await gatewayContainerId();
    expect(caddyId).not.toBe(previous);
    const recreated = await docker.getContainer(caddyId).inspect();
    expect(Object.keys(recreated.NetworkSettings.Networks)).not.toContain(network.name);
    expect(settings.container).toBe(recreated.Name.replace(/^\//, ''));

    // The server as compose starts it, with no engine given: it builds its own from the stored instance id. Only the
    // admin API is reached through a helper container, because the test runs outside the gateway's socket volume.
    const loaded = Promise.withResolvers<void>();
    const { client } = helperAdmin(settings.adminSocket);
    const result = await startServer({
      env: {
        ...(model.services['server']?.environment as Record<string, string>),
        ITS_HOSTED_API_HOST: '127.0.0.1',
        ITS_HOSTED_API_PORT: String(await freePort()),
        ITS_HOSTED_DATA_DIR: dataDir,
        ITS_HOSTED_PRIVATE_PORTS: changedPorts,
        // This server runs on the host, without an address on control. `panel.docker.test.ts` checks the panel.
        ITS_HOSTED_SERVER_CONTROL_ADDRESS: '',
      },
      stderr: (text) => process.stderr.write(text),
      gatewayAdmin: {
        config: client.config,
        load: async (config) => {
          await client.load(config);
          loaded.resolve();
        },
      },
    });
    if (!result.ok) throw new Error('The server did not start.');
    try {
      await loaded.promise;

      const base = `http://${PRIVATE_BIND}:${CHANGED_PORTS.first}`;
      expect(await (await fetch(`${base}/api/users`)).text()).toBe('api-users\n');
      expect(await (await fetch(`${base}/`)).text()).toBe('web\n');
      const joined = await docker.getContainer(caddyId).inspect();
      expect(joined.NetworkSettings.Networks[network.name]?.NetworkID).toBe(network.id);
    } finally {
      await result.server.close();
    }
  });
});
