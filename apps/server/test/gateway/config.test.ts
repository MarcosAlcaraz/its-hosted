import { describe, expect, it } from 'vitest';
import { serviceAlias } from '../../src/engine/policy.js';
import {
  buildCaddyConfig,
  type GatewaySettings,
  type GatewayState,
  type Upstream,
} from '../../src/gateway/config.js';
import { GatewayError } from '../../src/gateway/errors.js';
import { INSTANCE, NETWORK, SETTINGS } from './settings.js';

function upstream(release: string, service: string, port: number): Upstream {
  return { release, service, port, network: NETWORK };
}

function expectInvalid(
  state: GatewayState,
  settings: GatewaySettings = SETTINGS,
  instanceId = INSTANCE,
): GatewayError {
  let caught: unknown;
  try {
    buildCaddyConfig(settings, instanceId, state);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GatewayError);
  expect((caught as GatewayError).code).toBe('GATEWAY_INVALID_CONFIG');
  return caught as GatewayError;
}

describe('buildCaddyConfig', () => {
  it('keeps the admin API on its socket and the probe listener on the control address when empty', () => {
    expect(buildCaddyConfig(SETTINGS, INSTANCE, { apps: [], probes: [] })).toMatchSnapshot();
  });

  it('routes one service on its private port, bound to the edge address', () => {
    const config = buildCaddyConfig(SETTINGS, INSTANCE, {
      apps: [
        {
          app: 'blog',
          port: 20000,
          routes: [{ path: '/', upstream: upstream('r1', 'web', 8080) }],
        },
      ],
      probes: [],
    });

    expect(config).toMatchSnapshot();
  });

  it('tries the longest of two routes first and keeps the path', () => {
    const config = buildCaddyConfig(SETTINGS, INSTANCE, {
      apps: [
        {
          app: 'shop',
          port: 20001,
          routes: [
            { path: '/', upstream: upstream('r2', 'web', 3000) },
            { path: '/api', upstream: upstream('r2', 'api', 8000) },
          ],
        },
      ],
      probes: [{ app: 'shop', upstream: upstream('r3', 'api', 8000) }],
    });

    expect(config).toMatchSnapshot();
  });

  it('gives several apps their own listeners, in a stable order, and skips apps without routes', () => {
    const apps = [
      {
        app: 'wiki',
        port: 20002,
        routes: [{ path: '/docs', upstream: upstream('w1', 'web', 80) }],
      },
      {
        app: 'blog',
        port: 20000,
        routes: [{ path: '/', upstream: upstream('b1', 'web', 8080) }],
      },
      { app: 'stopped', port: 20003, routes: [] },
    ];
    const probes = [
      { app: 'wiki', upstream: upstream('w2', 'web', 80) },
      { app: 'blog', upstream: upstream('b2', 'web', 8080) },
    ];

    const config = buildCaddyConfig(SETTINGS, INSTANCE, { apps, probes });

    expect(config).toMatchSnapshot();
    expect(
      buildCaddyConfig(SETTINGS, INSTANCE, {
        apps: [...apps].reverse(),
        probes: [...probes].reverse(),
      }),
    ).toEqual(config);
  });

  it('brackets an IPv6 listener address', () => {
    const config = buildCaddyConfig(
      { ...SETTINGS, edgeAddress: 'fd00::2', edgeSubnet: 'fd00::/64', controlAddress: 'fd00:1::2' },
      INSTANCE,
      {
        apps: [
          {
            app: 'blog',
            port: 20000,
            routes: [{ path: '/', upstream: upstream('r1', 'web', 80) }],
          },
        ],
        probes: [],
      },
    );

    expect(config.apps.http.servers['app-blog']?.listen).toEqual(['[fd00::2]:20000']);
    expect(config.apps.http.servers['probe']?.listen).toEqual(['[fd00:1::2]:8480']);
  });

  it.each([
    ['a placeholder in a path', '/{env.SECRET}'],
    ['a wildcard', '/api/*'],
    ['a trailing slash', '/api/'],
    ['a dot segment', '/api/..'],
    ['a relative path', 'api'],
  ])('refuses %s without repeating it', (_name, path) => {
    const error = expectInvalid({
      apps: [
        {
          app: 'shop',
          port: 20000,
          routes: [{ path, upstream: upstream('r1', 'web', 80) }],
        },
      ],
      probes: [],
    });

    expect(error.message).toBe('A route path is not valid.');
  });

  it.each([
    ['an address', '10.237.11.1'],
    ['a placeholder', '{http.request.host}'],
    ["another service's alias", serviceAlias(INSTANCE, 'blog', 'r1', 'web')],
    // Up to 150 characters, more than one DNS label holds.
    [
      'a container name',
      `its-hosted-${INSTANCE}_${'a'.repeat(40)}_${'b'.repeat(40)}_${'c'.repeat(40)}`,
    ],
  ])('refuses an upstream whose service or release is %s', (_name, name) => {
    for (const upstream of [
      { release: 'r1', service: name, port: 80, network: NETWORK },
      { release: name, service: 'web', port: 80, network: NETWORK },
    ]) {
      const error = expectInvalid({
        apps: [{ app: 'shop', port: 20000, routes: [{ path: '/', upstream }] }],
        probes: [],
      });
      expectInvalid({ apps: [], probes: [{ app: 'shop', upstream }] });

      expect(error.message).not.toContain(name);
    }
  });

  it("dials only the alias of the app's own service in this installation", () => {
    const own = serviceAlias(INSTANCE, 'shop', 'r1', 'web');
    const config = buildCaddyConfig(SETTINGS, INSTANCE, {
      apps: [
        { app: 'shop', port: 20000, routes: [{ path: '/', upstream: upstream('r1', 'web', 80) }] },
      ],
      probes: [{ app: 'shop', upstream: upstream('r1', 'web', 80) }],
    });
    const dials = JSON.stringify(config).match(/"dial":"[^"]*"/g);

    expect(dials).toEqual([`"dial":"${own}:80"`, `"dial":"${own}:80"`]);
    // Another app, release or installation: the same upstream can never lead to its service.
    for (const other of [
      serviceAlias(INSTANCE, 'blog', 'r1', 'web'),
      serviceAlias(INSTANCE, 'shop', 'r2', 'web'),
      serviceAlias('fedcba9876543210', 'shop', 'r1', 'web'),
    ]) {
      expect(JSON.stringify(config)).not.toContain(other);
    }
    const blog = buildCaddyConfig(SETTINGS, INSTANCE, {
      apps: [
        { app: 'blog', port: 20000, routes: [{ path: '/', upstream: upstream('r1', 'web', 80) }] },
      ],
      probes: [],
    });
    expect(JSON.stringify(blog)).not.toContain(own);
  });

  it('refuses an instance id that is not valid', () => {
    expectInvalid({ apps: [], probes: [] }, SETTINGS, 'not-an-instance');
  });

  it.each(['host', 'bridge', 'a'.repeat(63), 'A'.repeat(64)])(
    'refuses an upstream whose release network is %s, not a network id',
    (network) => {
      const route = { path: '/', upstream: { ...upstream('r1', 'web', 80), network } };

      const error = expectInvalid({
        apps: [{ app: 'shop', port: 20000, routes: [route] }],
        probes: [],
      });

      expect(error.message).toBe('The release network of a route is not valid.');
    },
  );

  it('leaves the loggers that write request URIs and headers out of Caddy log', () => {
    expect(buildCaddyConfig(SETTINGS, INSTANCE, { apps: [], probes: [] }).logging).toEqual({
      logs: { default: { exclude: ['http.log.error', 'http.handlers.reverse_proxy'] } },
    });
  });

  it('refuses two apps on one port and a probe target given twice', () => {
    const route = { path: '/', upstream: upstream('r1', 'web', 80) };
    expectInvalid({
      apps: [
        { app: 'shop', port: 20000, routes: [route] },
        { app: 'blog', port: 20000, routes: [route] },
      ],
      probes: [],
    });
    const probe = { app: 'shop', upstream: upstream('r1', 'web', 80) };
    expectInvalid({ apps: [], probes: [probe, probe] });
  });

  it('refuses an admin socket that is not a plain absolute path', () => {
    expectInvalid({ apps: [], probes: [] }, { ...SETTINGS, adminSocket: '/run/admin.sock|0777' });
  });

  it.each<[keyof GatewaySettings, string, string]>([
    ['edgeAddress', '0.0.0.0', 'The edge address must be a specific IP address.'],
    ['edgeAddress', '::', 'The edge address must be a specific IP address.'],
    ['edgeAddress', '0:0:0:0:0:0:0:0', 'The edge address must be a specific IP address.'],
    ['controlAddress', '0.0.0.0', 'The control address must be a specific IP address.'],
    ['controlAddress', '::', 'The control address must be a specific IP address.'],
    ['controlAddress', '::ffff:0.0.0.0', 'The control address must be a specific IP address.'],
    ['privateBind', '0.0.0.0', 'The private bind address must be a specific IP address.'],
    ['privateBind', '::', 'The private bind address must be a specific IP address.'],
  ])(
    'refuses the unspecified %s %s, which would listen on every interface',
    (field, value, text) => {
      const error = expectInvalid({ apps: [], probes: [] }, { ...SETTINGS, [field]: value });

      expect(error.message).toBe(text);
    },
  );

  it('refuses an IPv6 private bind other than loopback, where it could serve no client', () => {
    const error = expectInvalid({ apps: [], probes: [] }, { ...SETTINGS, privateBind: 'fd00::20' });

    expect(error.message).toBe(
      'The private bind address must be an IPv4 address or IPv6 loopback.',
    );
  });

  it('refuses an edge address outside the edge subnet', () => {
    expectInvalid({ apps: [], probes: [] }, { ...SETTINGS, edgeSubnet: '10.9.0.0/24' });
  });

  it('closes connections from the edge subnet first when the private bind is not loopback', () => {
    const state = {
      apps: [
        {
          app: 'blog',
          port: 20000,
          routes: [{ path: '/', upstream: upstream('r1', 'web', 80) }],
        },
      ],
      probes: [],
    };

    const lan = buildCaddyConfig({ ...SETTINGS, privateBind: '192.168.1.20' }, INSTANCE, state);
    const loopback = buildCaddyConfig(SETTINGS, INSTANCE, state);

    expect(lan.apps.http.servers['app-blog']?.routes[0]).toEqual({
      match: [{ remote_ip: { ranges: ['10.237.10.0/24'] } }],
      handle: [{ handler: 'static_response', abort: true }],
      terminal: true,
    });
    expect(lan.apps.http.servers['app-blog']?.routes.slice(1)).toEqual(
      loopback.apps.http.servers['app-blog']?.routes,
    );
    expect(JSON.stringify(loopback)).not.toContain('remote_ip');
  });

  describe('the panel', () => {
    const PANEL = { address: '10.237.11.3', port: 8471 };
    const EMPTY = { apps: [], probes: [] };
    const lan = { ...SETTINGS, privateBind: '192.168.1.20', panel: PANEL };

    it('is served without any app, and closed to connections from the edge subnet', () => {
      const server = buildCaddyConfig(lan, INSTANCE, EMPTY).apps.http.servers['panel'];

      expect(server).toMatchSnapshot();
      // On loopback, Docker gives every client the edge network's address, and apps cannot reach it.
      const loopback = buildCaddyConfig({ ...SETTINGS, panel: PANEL }, INSTANCE, EMPTY);
      expect(loopback.apps.http.servers['panel']?.routes).toEqual(server?.routes.slice(1));
    });

    it('never shares its port with an app, and needs a specific address', () => {
      const route = { path: '/', upstream: upstream('r1', 'web', 80) };
      expectInvalid({ apps: [{ app: 'shop', port: 8471, routes: [route] }], probes: [] }, lan);
      expectInvalid(EMPTY, { ...lan, panel: { ...PANEL, address: '0.0.0.0' } });
      expectInvalid(EMPTY, { ...lan, panel: { ...PANEL, port: 0 } });
    });
  });

  it('never names apps, releases or services in its errors', () => {
    // Valid names can still carry something the client should not see repeated.
    const app = 'token-sk-live-4242';
    const release = 'password-hunter2';
    const service = 'apikey-abcdef';
    const route = { path: '/', upstream: upstream(release, service, 80) };
    const probe = { app, upstream: upstream(release, service, 80) };
    const errors = [
      expectInvalid({ apps: [{ app, port: 20000, routes: [route, route] }], probes: [] }),
      expectInvalid({
        apps: [
          { app, port: 20000, routes: [route] },
          { app, port: 20001, routes: [route] },
        ],
        probes: [],
      }),
      expectInvalid({
        apps: [
          { app, port: 20000, routes: [route] },
          { app: `${app}-2`, port: 20000, routes: [route] },
        ],
        probes: [],
      }),
      expectInvalid({ apps: [{ app, port: 0, routes: [route] }], probes: [] }),
      expectInvalid({
        apps: [{ app, port: 20000, routes: [{ ...route, path: '/{x}' }] }],
        probes: [],
      }),
      expectInvalid({ apps: [], probes: [probe, probe] }),
      expectInvalid({
        apps: [],
        probes: [{ ...probe, upstream: { ...probe.upstream, service: '{http.request.host}' } }],
      }),
      expectInvalid({ apps: [], probes: [{ ...probe, upstream: { ...probe.upstream, port: 0 } }] }),
    ];

    for (const error of errors) {
      for (const name of [app, release, service]) expect(error.message).not.toContain(name);
    }
  });
});
