import { describe, expect, it } from 'vitest';
import { DEFAULT_SOURCE_LIMITS, loadConfig } from '../src/config.js';
import { startServer } from '../src/start.js';

describe('loadConfig', () => {
  it('uses safe defaults, with the API on 127.0.0.1', () => {
    expect(loadConfig({})).toEqual({
      api: { host: '127.0.0.1', port: 8470 },
      dataDir: '/var/lib/its-hosted',
      logLevel: 'info',
      sources: { maxUploadBytes: 524_288_000, maxExtractedBytes: 2_147_483_648, maxFiles: 50_000 },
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
      }),
    ).toEqual({
      api: { host: '::1', port: 9000 },
      dataDir: '/srv/data',
      logLevel: 'warn',
      sources: { ...DEFAULT_SOURCE_LIMITS, maxFiles: 100 },
    });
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
      },
      stderr: (text) => (stderr += text),
    });

    expect(result).toEqual({ ok: false, exitCode: expect.any(Number) });
    expect(result.ok === false && result.exitCode).not.toBe(0);
    expect(stderr).toContain('ITS_HOSTED_API_PORT');
    expect(stderr).toContain('ITS_HOSTED_DATA_DIR');
    expect(stderr).toContain('ITS_HOSTED_SOURCE_MAX_BYTES');
    expect(stderr).not.toContain('abc');
  });
});
