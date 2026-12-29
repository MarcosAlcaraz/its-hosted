import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DockerContainerEngine,
  generateInstanceId,
  LABELS,
  type NetworkSummary,
} from '../../src/engine/index.js';
import { inSubnet } from '../../src/gateway/config.js';
import { SECURITY_HEADERS } from '../../src/panel/app.js';
import {
  docker,
  ensureImage,
  gatewayContainerId,
  NODE,
  PRIVATE_BIND,
  PROJECT,
  runHelper,
} from '../gateway/compose-stack.docker.js';
import { install, PANEL_PORT, type Installation } from './installation.docker.js';

// Runs only under `pnpm test:docker`, on a disposable engine. It shows who can reach the panel, and what the server sees,
// with the real image, Compose file, Caddy and Docker networking.
const TIMEOUT_MS = 600_000;
const EDGE = '10.237.10.2';
const EDGE_SUBNET = '10.237.10.0/24';

/** Prints, for each URL, the status of its answer, or `none` when there is none within 5 seconds. */
const GET_SCRIPT = `
Promise.all(process.argv.slice(1).map((url) =>
  fetch(url, { signal: AbortSignal.timeout(5000) })
    .then((answer) => answer.status, () => 'none')
    .then((result) => [url, result]),
)).then((results) => process.stdout.write('RESULT' + JSON.stringify(Object.fromEntries(results))));
`;

function resultOf(output: string): Record<string, number | 'none'> {
  return JSON.parse(output.slice(output.indexOf('RESULT') + 'RESULT'.length)) as ReturnType<
    typeof resultOf
  >;
}

/** The addresses of a container, by network name. */
async function addressesOf(id: string): Promise<Record<string, string>> {
  const { NetworkSettings } = await docker.getContainer(id).inspect();
  return Object.fromEntries(
    Object.entries(NetworkSettings.Networks).map(([name, network]) => [name, network.IPAddress]),
  );
}

describe('the panel of a whole installation', () => {
  // Apps of an installation of their own, so the server of the test leaves them alone.
  const engine = new DockerContainerEngine({ instanceId: generateInstanceId() });
  let installation: Installation;
  let network: NetworkSummary | undefined;

  beforeAll(async () => {
    await ensureImage(NODE);
    installation = await install();
  }, TIMEOUT_MS);

  afterAll(async () => {
    const owned = await docker.listContainers({
      all: true,
      filters: { label: [`${LABELS.instance}=${engine.instanceId}`] },
    });
    for (const { Id } of owned) await docker.getContainer(Id).remove({ force: true });
    await installation?.remove();
    if (network !== undefined) await engine.removeNetwork(network.id);
  }, TIMEOUT_MS);

  it('serves a client of the host, on the private address only', async () => {
    const answer = await fetch(installation.panelUrl());

    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("<title>It's Hosted</title>");
    expect(Object.fromEntries(answer.headers)).toMatchObject(SECURITY_HEADERS);
    await expect(fetch(`http://127.0.0.1:${PANEL_PORT}`)).rejects.toThrow();
  });

  it('gives an app no answer by the private, the gateway or the server addresses', async () => {
    const scope = { app: 'blog', release: 'r1' };
    network = await engine.createNetwork(scope);
    const gateway = await gatewayContainerId();
    const { Name } = await docker.getContainer(gateway).inspect();
    const control = (await addressesOf(gateway))[`${PROJECT}_control`] ?? '';
    // As for any app: the gateway joins the network of its release.
    await engine.attachGateway({ container: Name.replace(/^\//, ''), addresses: [EDGE, control] }, [
      { id: network.id, ...scope },
    ]);
    const [server] = await docker.listContainers({
      filters: {
        label: [`com.docker.compose.project=${PROJECT}`, 'com.docker.compose.service=server'],
      },
    });
    const url = (address: string): string => `http://${address}:${PANEL_PORT}/`;
    const serverAddresses = await addressesOf(server?.Id ?? '');
    const targets = [
      PRIVATE_BIND,
      ...Object.values(await addressesOf(gateway)),
      ...Object.values(serverAddresses),
    ].map(url);
    // The private address, the gateway on three networks and the server on two.
    expect(new Set(targets).size).toBe(6);

    const app = await engine.createService({
      ...{ ...scope, service: 'web', image: NODE },
      command: ['node', '-e', GET_SCRIPT, ...targets],
    });
    await engine.startContainer(app.id);
    await docker.getContainer(app.id).wait();
    const log = await docker.getContainer(app.id).logs({ stdout: true, stderr: true });

    expect(resultOf(log.toString('utf8'))).toEqual(
      Object.fromEntries(targets.map((target) => [target, 'none'])),
    );
    // The check works: from the trusted networks, the same script gets answers of the panel.
    const onControl = url(serverAddresses[`${PROJECT}_control`] ?? '');
    for (const [trusted, target, status] of [
      [`${PROJECT}_control`, onControl, 200],
      // The server listens on control only, not on its other network.
      [`${PROJECT}_api`, url(serverAddresses[`${PROJECT}_api`] ?? ''), 'none'],
    ] as const) {
      const output = await runHelper({ script: GET_SCRIPT, args: [target], network: trusted });
      expect(resultOf(output)).toEqual({ [target]: status });
    }
  });

  it(
    'counts attempts by the address of the client, or by a shared one with a loopback bind',
    async () => {
      /** Fails to sign in, with an address of its own in the header, and returns the address that the server counted. */
      const countedAddress = async (): Promise<string[]> => {
        // Forgets what was counted before.
        await installation.newCode();
        const answer = await fetch(`${installation.panelUrl()}/panel/v1/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1' },
          body: JSON.stringify({ password: 'not the password' }),
        });
        expect(answer.status).toBe(401);
        const script = `const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync('/var/lib/its-hosted/its-hosted.db', { readOnly: true });
        const rows = db.prepare('SELECT address FROM owner_attempts').all();
        console.log(JSON.stringify(rows.map((row) => row.address)));`;
        return JSON.parse(await installation.exec('node', '--eval', script)) as string[];
      };

      // This client has the address of the host itself, as a device on the LAN or the tailnet has its own.
      expect(await countedAddress()).toEqual([PRIVATE_BIND]);

      await installation.moveTo('127.0.0.1');
      const shared = await countedAddress();
      // Docker translates connections to loopback, so every client is seen at the address of the edge network.
      expect(shared).toHaveLength(1);
      expect(inSubnet(shared[0] ?? '', EDGE_SUBNET)).toBe(true);
      await expect(fetch(`http://${PRIVATE_BIND}:${PANEL_PORT}`)).rejects.toThrow();
    },
    TIMEOUT_MS,
  );
});
