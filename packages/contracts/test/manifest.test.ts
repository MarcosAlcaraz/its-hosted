import { describe, expect, it, vi } from 'vitest';
import { ManifestError, ManifestSchema, parseManifest } from '../src/index.js';

function issuesOf(text: string): readonly string[] {
  try {
    parseManifest(text);
  } catch (error) {
    if (error instanceof ManifestError) return error.issues;
    throw error;
  }
  throw new Error('expected the manifest to be refused');
}

const TWO_SERVICES = `
name: shop
env:
  LOG_LEVEL: info
services:
  web:
    path: web
    dockerfile: Dockerfile
    port: 3000
    route: /
  api:
    path: api
    dockerfile: Dockerfile
    port: 8080
    route: /api
    health: /healthz
    resources: { memoryMiB: 256, cpus: 0.5, pids: 128 }
    env:
      DATABASE_HOST: db
`;

describe('parseManifest', () => {
  it('accepts a front end and a back end as one app with two services', () => {
    const manifest = parseManifest(TWO_SERVICES);
    expect(manifest.name).toBe('shop');
    expect(Object.keys(manifest.services)).toEqual(['web', 'api']);
    expect(manifest.services.web?.route).toBe('/');
    expect(manifest.services.api).toMatchObject({ route: '/api', health: '/healthz' });
  });

  it('refuses unknown fields and says where they are', () => {
    const issues = issuesOf(
      TWO_SERVICES.replace('    port: 3000', '    port: 3000\n    replicas: 3'),
    );
    expect(issues).toEqual([
      'services.web: has a field that is not known (known fields: path, dockerfile, port, route, health, resources, env)',
    ]);
  });

  it('never repeats keys it does not accept', () => {
    const marker = 'ghp_SENSITIVE_MARKER';
    const issues = issuesOf(`
name: shop
${marker}: 1
"x\\e[31m${marker}": 2
env:
  "1${marker}": a
services:
  Web_${marker}:
    path: .
    dockerfile: Dockerfile
  web:
    path: .
    dockerfile: Dockerfile
    ${marker}: 3
    env:
      "bad name ${marker}": b
`);
    const text = issues.join('\n');
    expect(text).not.toContain('SENSITIVE');
    expect(text).not.toContain('\u001b');
    expect(issues).toEqual([
      expect.stringMatching(/^env\.\*: is not a valid name: variable names use/),
      expect.stringMatching(/^services\.\*: is not a valid name: expected 2 to 31 lowercase/),
      expect.stringMatching(/^services\.web\.env\.\*: is not a valid name: variable names use/),
      expect.stringMatching(/^services\.web: has a field that is not known/),
      '(top level): has 2 fields that are not known (known fields: name, env, services)',
    ]);
  });

  it('refuses a repeated route and names both services', () => {
    const issues = issuesOf(TWO_SERVICES.replace('route: /api', 'route: /'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^services: route "\/" is used by web and api/);
  });

  it('does not repeat a route that is not valid, even when two services share it', () => {
    const route = '"/a b SENSITIVE_MARKER\\e"';
    const issues = issuesOf(
      TWO_SERVICES.replace('route: /api', `route: ${route}`).replace('route: /', `route: ${route}`),
    );
    expect(issues.join('\n')).not.toContain('SENSITIVE');
    expect(issues).toEqual([
      expect.stringMatching(/^services\.web\.route: expected a path such as/),
      expect.stringMatching(/^services\.api\.route: expected a path such as/),
    ]);
  });

  it('refuses a secret-looking variable without showing its value', () => {
    const text = TWO_SERVICES.replace('LOG_LEVEL: info', 'STRIPE_SECRET: sk_live_value_123');
    const issues = issuesOf(text);
    expect(issues).toEqual([expect.stringMatching(/^env\.STRIPE_SECRET: looks like a secret/)]);
    let message = '';
    try {
      parseManifest(text);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('sk_live_value_123');
  });

  it.each(['API_TOKEN', 'DB_PASSWORD', 'SIGNING_KEY', 'service_secret'])(
    'treats %s as secret-looking, also inside a service',
    (name) => {
      const issues = issuesOf(TWO_SERVICES.replace('DATABASE_HOST: db', `${name}: x`));
      expect(issues).toEqual([
        expect.stringMatching(new RegExp(`^services\\.api\\.env\\.${name}: looks like a secret`)),
      ]);
    },
  );

  it('checks names, the number of services and paths that leave the project', () => {
    const issues = issuesOf(`
name: Shop
services:
  web:
    path: ../outside
    dockerfile: /etc/Dockerfile
    route: /
`);
    expect(issues).toEqual([
      expect.stringMatching(/^name: expected 2 to 31 lowercase/),
      expect.stringMatching(/^services\.web\.path: expected a path inside the project/),
      expect.stringMatching(/^services\.web\.dockerfile: expected a path inside the project/),
      'services.web.route: needs a port',
    ]);
    expect(issuesOf('name: shop\nservices: {}\n')).toEqual([
      'services: expected 1 to 5 services, found 0',
    ]);
    expect(issuesOf('name: shop\n')).toEqual(['services: is required']);
    expect(issuesOf('name: shop\nservices:\n  Web: { path: ., dockerfile: Dockerfile }\n')).toEqual(
      [expect.stringMatching(/^services\.\*: is not a valid name: expected 2 to 31 lowercase/)],
    );
  });

  it('refuses keys that are not plain text without printing a warning that quotes them', () => {
    const marker = 'ghp_SENSITIVE_MARKER';
    const warnings: unknown[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    const emitWarning = vi.spyOn(process, 'emitWarning');
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const texts = [
        `name: shop\n[${marker}]: val\nservices: {}\n`,
        `name: shop\nservices:\n  web: { path: ., dockerfile: Dockerfile }\n  ? { ${marker}: "\\e" }\n  : x\n`,
        `name: shop\nanchor: &a [${marker}]\nservices:\n  *a : x\n`,
      ];
      for (const text of texts) {
        const issues = issuesOf(text);
        expect(issues).toEqual([
          expect.stringMatching(/^line \d+, column \d+: uses a key that is not plain text/),
        ]);
        expect(issues.join('\n')).not.toContain('SENSITIVE');
      }
      expect(emitWarning).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      emitWarning.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it('refuses keys that are not text instead of letting them replace the text key', () => {
    const service = '{ path: ., dockerfile: Dockerfile }';
    for (const [typed, text] of [
      ['true', '"true"'],
      ['12', '"12"'],
      ['null', '"null"'],
    ]) {
      const both = `name: shop\nservices:\n  ${text}: ${service}\n  ${typed}: ${service}\n`;
      expect(issuesOf(both)).toEqual([
        expect.stringMatching(/^line 4, column 3: uses a key that is not plain text/),
      ]);
    }
  });

  it('refuses a service or variable named __proto__ instead of dropping it, without repeating it', () => {
    const services = issuesOf(`
name: shop
services:
  web: { path: ., dockerfile: Dockerfile }
  __proto__: { path: ., dockerfile: Dockerfile }
`);
    expect(services).toEqual([
      expect.stringMatching(/^services: has a service name that is not valid: expected 2 to 31/),
    ]);
    expect(services.join('\n')).not.toContain('proto');
    const env = issuesOf(
      TWO_SERVICES.replace('LOG_LEVEL: info', 'LOG_LEVEL: info\n  __proto__: x'),
    );
    expect(env).toEqual(['env: has a variable name that is reserved and cannot be used']);
    // Also for callers that validate parsed JSON, where `__proto__` is an own key as well.
    const json = JSON.parse(
      '{"name":"shop","services":{"web":{"path":".","dockerfile":"D"},"__proto__":{"path":".","dockerfile":"D"}}}',
    ) as unknown;
    expect(ManifestSchema.safeParse(json).success).toBe(false);
  });

  it('reports YAML errors by position without quoting the text', () => {
    const issues = issuesOf('name: shop\nenv:\n  A: "unterminated sk_live_value\n');
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join('\n')).toMatch(/line \d+, column \d+: not valid YAML/);
    expect(issues.join('\n')).not.toContain('sk_live_value');
    expect(issuesOf('name: a\nname: b\n').join('\n')).toMatch(/DUPLICATE_KEY/);
  });
});
