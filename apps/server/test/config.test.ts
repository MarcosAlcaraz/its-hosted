import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_BUILD_SETTINGS,
  DEFAULT_SOURCE_LIMITS,
  loadConfig,
  MAX_BUILD_TIMEOUT_SECONDS,
} from '../src/config.js';
import { startServer } from '../src/start.js';

describe('loadConfig', () => {
  it('uses safe defaults, with the API on 127.0.0.1', () => {
    expect(loadConfig({})).toEqual({
      api: { host: '127.0.0.1', port: 8470 },
      dataDir: '/var/lib/its-hosted',
      logLevel: 'info',
      privatePorts: { first: 20000, last: 20099 },
      gateway: null,
      panel: null,
      appsMemoryMiB: null,
      sources: { maxUploadBytes: 524_288_000, maxExtractedBytes: 2_147_483_648, maxFiles: 50_000 },
      builds: {
        concurrency: 1,
        cpus: 2,
        memoryMiB: 2048,
        timeoutSeconds: 900,
        cacheMaxMiB: 10_240,
        minFreeDiskMiB: 5120,
      },
    });
  });

  it('accepts valid values', () => {
    expect(
      loadConfig({
        ITS_HOSTED_API_HOST: '::1',
        ITS_HOSTED_API_PORT: '9000',
        ITS_HOSTED_DATA_DIR: '/srv/data',
        ITS_HOSTED_LOG_LEVEL: 'warn',
        ITS_HOSTED_SOURCE_MAX_FILES: '100',
        ITS_HOSTED_BUILD_CPUS: '1.5',
        ITS_HOSTED_BUILD_CONCURRENCY: '2',
      }),
    ).toEqual({
      api: { host: '::1', port: 9000 },
      dataDir: '/srv/data',
      logLevel: 'warn',
      privatePorts: { first: 20000, last: 20099 },
      gateway: null,
      panel: null,
      appsMemoryMiB: null,
      sources: { ...DEFAULT_SOURCE_LIMITS, maxFiles: 100 },
      builds: { ...DEFAULT_BUILD_SETTINGS, cpus: 1.5, concurrency: 2 },
    });
  });

  it('takes the memory for apps as a positive number of MiB', () => {
    expect(loadConfig({ ITS_HOSTED_APPS_MEMORY_MIB: '2048' }).appsMemoryMiB).toBe(2048);
    // As the deploy file passes it when it is not set.
    expect(loadConfig({ ITS_HOSTED_APPS_MEMORY_MIB: '' }).appsMemoryMiB).toBeNull();
    expect(() => loadConfig({ ITS_HOSTED_APPS_MEMORY_MIB: '0' })).toThrow(
      'ITS_HOSTED_APPS_MEMORY_MIB',
    );
  });

  it('accepts only build time limits that a Node timer can keep', () => {
    // Node runs a timer of more than 2^31 - 1 ms after about 1 ms.
    expect(MAX_BUILD_TIMEOUT_SECONDS).toBe(2_147_483);
    expect(MAX_BUILD_TIMEOUT_SECONDS * 1000).toBeLessThanOrEqual(2 ** 31 - 1);
    const largest = loadConfig({ ITS_HOSTED_BUILD_TIMEOUT_SECONDS: '2147483' });
    expect(largest.builds.timeoutSeconds).toBe(MAX_BUILD_TIMEOUT_SECONDS);

    let error: unknown;
    try {
      loadConfig({ ITS_HOSTED_BUILD_TIMEOUT_SECONDS: '2147484' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues).toEqual([
      {
        variable: 'ITS_HOSTED_BUILD_TIMEOUT_SECONDS',
        message: 'expected a positive integer of at most 2147483',
      },
    ]);
  });

  it('uses the gateway when its admin socket is set', () => {
    const config = loadConfig({
      ITS_HOSTED_PRIVATE_PORTS: '21000-21009',
      ITS_HOSTED_GATEWAY_SOCKET: '/run/its-hosted-gateway/admin.sock',
      ITS_HOSTED_GATEWAY_EDGE_ADDRESS: '10.1.0.2',
      ITS_HOSTED_EDGE_SUBNET: '10.1.0.0/24',
    });

    expect(config.privatePorts).toEqual({ first: 21000, last: 21009 });
    expect(config.gateway).toEqual({
      adminSocket: '/run/its-hosted-gateway/admin.sock',
      edgeAddress: '10.1.0.2',
      controlAddress: '10.237.11.2',
      probePort: 8480,
      privateBind: '127.0.0.1',
      edgeSubnet: '10.1.0.0/24',
    });
  });

  it('refuses a private port range or admin socket it cannot use, without repeating them', () => {
    let caught: unknown;
    try {
      loadConfig({
        ITS_HOSTED_PRIVATE_PORTS: '80-90',
        ITS_HOSTED_GATEWAY_SOCKET: '/run/admin.sock|0777',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as ConfigError).message;
    expect(message).toContain('ITS_HOSTED_PRIVATE_PORTS');
    expect(message).toContain('ITS_HOSTED_GATEWAY_SOCKET');
    expect(message).not.toContain('80-90');
    expect(message).not.toContain('|0777');
  });
});

describe('loadConfig gateway addresses', () => {
  function issues(env: Record<string, string>): string[] {
    try {
      loadConfig({ ITS_HOSTED_GATEWAY_SOCKET: '/run/its-hosted-gateway/admin.sock', ...env });
    } catch (error) {
      if (error instanceof ConfigError) return error.issues.map((issue) => issue.variable);
      throw error;
    }
    return [];
  }

  it.each(['0.0.0.0', '::'])('refuses the unspecified address %s for every listener', (value) => {
    expect(
      issues({
        ITS_HOSTED_GATEWAY_EDGE_ADDRESS: value,
        ITS_HOSTED_GATEWAY_CONTROL_ADDRESS: value,
        ITS_HOSTED_PRIVATE_BIND: value,
      }),
    ).toEqual([
      'ITS_HOSTED_GATEWAY_EDGE_ADDRESS',
      'ITS_HOSTED_GATEWAY_CONTROL_ADDRESS',
      'ITS_HOSTED_PRIVATE_BIND',
    ]);
  });

  it.each(['127.0.0.1', '192.168.1.20', '100.64.0.7', '::1'])(
    'accepts the private bind %s, where the gateway can serve clients',
    (value) => {
      expect(issues({ ITS_HOSTED_PRIVATE_BIND: value })).toEqual([]);
    },
  );

  it.each(['fd00::20', '2001:db8::20', 'fe80::1', '::ffff:192.168.1.20'])(
    'refuses the IPv6 private bind %s, where Docker would hide every client behind the edge address',
    (value) => {
      let message = '';
      try {
        loadConfig({
          ITS_HOSTED_GATEWAY_SOCKET: '/run/its-hosted-gateway/admin.sock',
          ITS_HOSTED_PRIVATE_BIND: value,
        });
      } catch (error) {
        if (error instanceof ConfigError) message = error.message;
      }

      expect(message).toContain('ITS_HOSTED_PRIVATE_BIND: expected an IPv4 address or ::1');
      expect(message).not.toContain(value);
    },
  );

  it('has a panel where the server has an address on control', () => {
    const env = {
      ITS_HOSTED_GATEWAY_SOCKET: '/run/its-hosted-gateway/admin.sock',
      ITS_HOSTED_SERVER_CONTROL_ADDRESS: '10.237.11.3',
    };
    const config = loadConfig({ ...env, ITS_HOSTED_PRIVATE_BIND: '::1' });

    expect(config.panel).toEqual({ host: '10.237.11.3', port: 8471, url: 'http://[::1]:8471/' });
    expect(config.gateway?.panel).toEqual({ address: '10.237.11.3', port: 8471 });
    expect(loadConfig({ ...env, ITS_HOSTED_GATEWAY_SOCKET: '' }).panel).toBeNull();
    expect(loadConfig({ ...env, ITS_HOSTED_SERVER_CONTROL_ADDRESS: '' }).gateway?.panel).toBe(
      undefined,
    );
    expect(issues({ ITS_HOSTED_SERVER_CONTROL_ADDRESS: '0.0.0.0' })).toEqual([
      'ITS_HOSTED_SERVER_CONTROL_ADDRESS',
    ]);
  });

  it.each(['8470', '20000', '20099'])('refuses the panel port %s, which is in use', (value) => {
    expect(
      issues({ ITS_HOSTED_SERVER_CONTROL_ADDRESS: '10.237.11.3', ITS_HOSTED_PANEL_PORT: value }),
    ).toEqual(['ITS_HOSTED_PANEL_PORT']);
  });

  it('refuses an edge address outside the edge subnet', () => {
    expect(issues({ ITS_HOSTED_EDGE_SUBNET: '10.9.0.0/24' })).toEqual([
      'ITS_HOSTED_GATEWAY_EDGE_ADDRESS',
    ]);
  });
});

describe('startServer', () => {
  it('refuses to start on an invalid value and names the variable', async () => {
    let stderr = '';
    const result = await startServer({
      env: {
        ITS_HOSTED_API_PORT: 'abc',
        ITS_HOSTED_DATA_DIR: 'relative/path',
        ITS_HOSTED_SOURCE_MAX_BYTES: '0',
        ITS_HOSTED_BUILD_CPUS: '-1',
      },
      stderr: (text) => (stderr += text),
    });

    expect(result).toEqual({ ok: false, exitCode: expect.any(Number) });
    expect(result.ok === false && result.exitCode).not.toBe(0);
    expect(stderr).toContain('ITS_HOSTED_API_PORT');
    expect(stderr).toContain('ITS_HOSTED_DATA_DIR');
    expect(stderr).toContain('ITS_HOSTED_SOURCE_MAX_BYTES');
    expect(stderr).toContain('ITS_HOSTED_BUILD_CPUS');
    expect(stderr).not.toContain('abc');
  });
});
