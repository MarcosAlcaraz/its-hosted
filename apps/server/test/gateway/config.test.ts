import { describe, expect, it } from 'vitest';
import { containerName } from '../../src/engine/policy.js';
import {
  buildCaddyConfig,
  type GatewaySettings,
  type GatewayState,
  type Upstream,
} from '../../src/gateway/config.js';
import { GatewayError } from '../../src/gateway/errors.js';
import { INSTANCE, SETTINGS } from './settings.js';

function upstream(app: string, release: string, service: string, port: number): Upstream {
  return { host: containerName(INSTANCE, app, release, service), port };
}

function expectInvalid(state: GatewayState, settings: GatewaySettings = SETTINGS): GatewayError {
  let caught: unknown;
  try {
    buildCaddyConfig(settings, state);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GatewayError);
  expect((caught as GatewayError).code).toBe('GATEWAY_INVALID_CONFIG');
  return caught as GatewayError;
}

describe('buildCaddyConfig', () => {
  it('keeps the admin API on its socket and the probe listener on the control address when empty', () => {
    expect(buildCaddyConfig(SETTINGS, { apps: [], probes: [] })).toMatchSnapshot();
  });

  it('routes one service on its private port, bound to the edge address', () => {
    const config = buildCaddyConfig(SETTINGS, {
      apps: [
        {
          app: 'blog',
          port: 20000,
          routes: [{ path: '/', upstream: upstream('blog', 'r1', 'web', 8080) }],
        },
      ],
      probes: [],
    });

    expect(config).toMatchSnapshot();
  });

  it('tries the longest of two routes first and keeps the path', () => {
    const config = buildCaddyConfig(SETTINGS, {
      apps: [
        {
          app: 'shop',
          port: 20001,
          routes: [
            { path: '/', upstream: upstream('shop', 'r2', 'web', 3000) },
            { path: '/api', upstream: upstream('shop', 'r2', 'api', 8000) },
          ],
        },
      ],
      probes: [{ release: 'r3', service: 'api', upstream: upstream('shop', 'r3', 'api', 8000) }],
    });

    expect(config).toMatchSnapshot();
  });

  it('gives several apps their own listeners, in a stable order, and skips apps without routes', () => {
    const apps = [
      {
        app: 'wiki',
        port: 20002,
        routes: [{ path: '/docs', upstream: upstream('wiki', 'w1', 'web', 80) }],
      },
      {
        app: 'blog',
        port: 20000,
        routes: [{ path: '/', upstream: upstream('blog', 'b1', 'web', 8080) }],
      },
      { app: 'stopped', port: 20003, routes: [] },
    ];
    const probes = [
      { release: 'w2', service: 'web', upstream: upstream('wiki', 'w2', 'web', 80) },
      { release: 'b2', service: 'web', upstream: upstream('blog', 'b2', 'web', 8080) },
    ];

    const config = buildCaddyConfig(SETTINGS, { apps, probes });

    expect(config).toMatchSnapshot();
    expect(
      buildCaddyConfig(SETTINGS, { apps: [...apps].reverse(), probes: [...probes].reverse() }),
    ).toEqual(config);
  });

  it('brackets an IPv6 listener address', () => {
    const config = buildCaddyConfig(
      { ...SETTINGS, edgeAddress: 'fd00::2', controlAddress: 'fd00:1::2' },
      {
        apps: [
          {
            app: 'blog',
            port: 20000,
            routes: [{ path: '/', upstream: upstream('blog', 'r1', 'web', 80) }],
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
          routes: [{ path, upstream: upstream('shop', 'r1', 'web', 80) }],
        },
      ],
      probes: [],
    });

    expect(error.message).toBe('A route path of app shop is not valid.');
  });

  it.each([
    ['an address', '10.237.11.1'],
    ['another host', 'server'],
    ['a placeholder', '{http.request.host}'],
  ])('refuses an upstream that is %s', (_name, host) => {
    const error = expectInvalid({
      apps: [{ app: 'shop', port: 20000, routes: [{ path: '/', upstream: { host, port: 80 } }] }],
      probes: [],
    });

    expect(error.message).not.toContain(host);
  });

  it('refuses two apps on one port and a probe target given twice', () => {
    const route = { path: '/', upstream: upstream('shop', 'r1', 'web', 80) };
    expectInvalid({
      apps: [
        { app: 'shop', port: 20000, routes: [route] },
        { app: 'blog', port: 20000, routes: [route] },
      ],
      probes: [],
    });
    const probe = { release: 'r1', service: 'web', upstream: upstream('shop', 'r1', 'web', 80) };
    expectInvalid({ apps: [], probes: [probe, probe] });
  });

  it('refuses an admin socket that is not a plain absolute path', () => {
    expectInvalid({ apps: [], probes: [] }, { ...SETTINGS, adminSocket: '/run/admin.sock|0777' });
  });
});
