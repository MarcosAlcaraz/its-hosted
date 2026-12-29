import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach } from 'vitest';
import { buildApp } from '../../src/app.js';
import { buildPanel } from '../../src/panel/app.js';
import type { PanelFile } from '../../src/panel/files.js';
import { OwnerService } from '../../src/panel/owner.js';
import type { PasswordHasher } from '../../src/panel/passwords.js';
import { Store } from '../../src/store/store.js';
import { fakeClock, fakeSystem, type FakeClock } from '../helpers.js';

export const GATEWAY = '10.237.11.2';
export const PASSWORD = 'correct horse battery';

const fakeHash = (password: string) => Buffer.from(password).toString('hex');

/** Stands for the real hasher, which is slow on purpose. */
export const fakeHasher: PasswordHasher = {
  hash: async (password) => fakeHash(password),
  verify: async (password, stored) => stored === fakeHash(password),
};

export interface TestPanel {
  panel: FastifyInstance;
  /** The API of the clients on the same store. */
  api: FastifyInstance;
  store: Store;
  clock: FakeClock;
  /** What `its-hosted-admin owner setup` prints. */
  newCode(): string;
  /** A request through the gateway, from a client with this address. */
  send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options?: { body?: object; session?: string | undefined; address?: string },
  ): Promise<LightMyRequestResponse>;
  /** Sets the password with a new code and returns the session. */
  signedIn(): Promise<string>;
}

export function testPanel(
  options: { hasher?: PasswordHasher; files?: readonly PanelFile[] } = {},
): TestPanel {
  const store = Store.open(':memory:');
  const clock = fakeClock();
  const shared = { store, clock, system: fakeSystem, version: '1.2.3' };
  const api = buildApp(shared);
  const panel = buildPanel({
    ...shared,
    hasher: options.hasher ?? fakeHasher,
    files: options.files ?? [],
    gatewayAddress: GATEWAY,
  });
  afterEach(async () => {
    await Promise.all([panel.close(), api.close()]);
    store.close();
  });
  const newCode = () => new OwnerService(store, clock).createSetupCode();
  // `async`: Fastify only sends an injected request once somebody waits for it.
  const send: TestPanel['send'] = async (
    method,
    path,
    { body, session, address = '192.0.2.1' } = {},
  ) =>
    await panel.inject({
      method,
      url: `/panel/v1${path}`,
      remoteAddress: GATEWAY,
      headers: {
        'x-forwarded-for': address,
        ...(session === undefined ? {} : { authorization: `Bearer ${session}` }),
      },
      ...(body === undefined ? {} : { payload: body }),
    });
  return {
    panel,
    api,
    store,
    clock,
    newCode,
    send,
    signedIn: async () => {
      const answer = await send('POST', '/owner', {
        body: { code: newCode(), password: PASSWORD },
      });
      return (answer.json() as { session: string }).session;
    },
  };
}
