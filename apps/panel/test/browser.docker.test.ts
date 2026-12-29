import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PRIVATE_BIND } from '../../server/test/gateway/compose-stack.docker.js';
import { install, type Installation } from '../../server/test/panel/installation.docker.js';
import { ownerJourney } from './journey.js';

// The panel in a real browser, served by the real image through the gateway. Runs only under `pnpm test:docker`.
const TIMEOUT_MS = 600_000;

let installation: Installation;
let browser: Browser;
let app: Server;
const received: IncomingHttpHeaders[] = [];

beforeAll(async () => {
  installation = await install();
  browser = await chromium.launch();
  // Stands for an app: the same address as the panel, on another port.
  app = createServer((request, response) => {
    received.push(request.headers);
    response.setHeader('content-type', 'text/html').end('<title>app</title>');
  }).listen(0, PRIVATE_BIND);
  await once(app, 'listening');
}, TIMEOUT_MS);

afterAll(async () => {
  app?.close();
  await browser?.close();
  await installation?.remove();
}, TIMEOUT_MS);

it(
  'lets the owner set the password, sign in and sign out, and gives nothing to an app',
  { timeout: TIMEOUT_MS },
  async () => {
    const context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    const { port } = app.address() as AddressInfo;

    await ownerJourney(page, {
      url: installation.panelUrl(),
      appUrl: `http://${PRIVATE_BIND}:${port}/`,
      newCode: installation.newCode,
    });

    expect(received.length).toBeGreaterThan(0);
    for (const headers of received) {
      expect(Object.keys(headers)).not.toContain('cookie');
      expect(Object.keys(headers)).not.toContain('authorization');
      expect(JSON.stringify(headers)).not.toContain('ihs_');
    }
  },
);
