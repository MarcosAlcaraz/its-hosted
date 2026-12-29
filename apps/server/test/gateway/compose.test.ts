import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkCompose, type ComposeModel } from './compose-model.js';

const COMPOSE = new URL('../../../../deploy/compose.yaml', import.meta.url);
const FIXTURE = new URL('./fixtures/compose.config.json', import.meta.url);

/** `docker compose config` of deploy/compose.yaml, written by `pnpm compose:fixture`. */
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  source: string;
  config: ComposeModel;
};

describe('deploy/compose.yaml', () => {
  it('matches the fixture of its docker compose config output', () => {
    const source = createHash('sha256').update(readFileSync(COMPOSE)).digest('hex');

    // If this fails, run `pnpm compose:fixture` and review the new fixture.
    expect(fixture.source).toBe(source);
  });

  it('keeps the gateway isolated and the server wired to it', () => {
    expect(checkCompose(fixture.config)).toEqual([]);
  });

  it('publishes the panel and the private ports on 127.0.0.1 by default and binds the gateway to fixed addresses', () => {
    const gateway = fixture.config.services['gateway'];

    expect(new Set(gateway?.ports?.map((port) => port.host_ip))).toEqual(new Set(['127.0.0.1']));
    expect(gateway?.ports).toHaveLength(101);
    expect(gateway?.ports?.map((port) => port.target)).toContain(8471);
    expect(fixture.config.services['server']?.networks?.['control']).toEqual({
      ipv4_address: '10.237.11.3',
    });
    expect(gateway?.networks).toEqual({
      edge: { ipv4_address: '10.237.10.2', gw_priority: 100 },
      control: { ipv4_address: '10.237.11.2' },
    });
  });

  it.each<[string, (model: ComposeModel) => void, string]>([
    [
      'private ports on every address',
      (model) => model.services['gateway']?.ports?.forEach((port) => (port.host_ip = '0.0.0.0')),
      'private ports must be published on one address, never on all of them',
    ],
    [
      'a server that does not know the published address',
      (model) =>
        Object.assign(model.services['server']?.environment ?? {}, {
          ITS_HOSTED_PRIVATE_BIND: '192.0.2.10',
        }),
      'the private bind must be the published address',
    ],
    [
      'a panel that the server publishes itself',
      (model) => model.services['server']?.ports?.push({ host_ip: '127.0.0.1', target: 8471 }),
      'the server must publish nothing but the API',
    ],
    [
      'a panel on another address than the one of the server on control',
      (model) =>
        Object.assign(model.services['server']?.environment ?? {}, {
          ITS_HOSTED_SERVER_CONTROL_ADDRESS: '0.0.0.1',
        }),
      'the panel must listen on the address of the server on control',
    ],
    [
      'a control network with outside access',
      (model) => delete model.networks?.['control']?.internal,
      'control must be internal',
    ],
    [
      'the server on edge',
      (model) => Object.assign(model.services['server']?.networks ?? {}, { edge: null }),
      'the server must not join edge',
    ],
    [
      'the admin socket in an app container',
      (model) => {
        model.services['intruder'] = {
          volumes: [{ type: 'volume', source: 'gateway-admin', target: '/admin' }],
        };
      },
      'intruder mounts the admin socket',
    ],
    [
      'the admin API on TCP',
      (model) =>
        Object.assign(model.services['gateway']?.environment ?? {}, {
          CADDY_ADMIN: '0.0.0.0:2019',
        }),
      'the admin API must listen on a Unix socket',
    ],
    [
      'a server that cannot find the gateway container',
      (model) => delete model.services['server']?.environment?.['ITS_HOSTED_GATEWAY_CONTAINER'],
      'the server must name the gateway container',
    ],
    [
      'a server that Docker kills after its default time',
      (model) => delete model.services['server']?.stop_grace_period,
      'the server needs time to wait for Docker when it stops',
    ],
  ])('finds %s', (_name, change, problem) => {
    const model = structuredClone(fixture.config);
    change(model);

    expect(checkCompose(model)).toContain(problem);
  });
});
