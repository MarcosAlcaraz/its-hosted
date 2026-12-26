import { describe, expect, it } from 'vitest';
import { ManifestError, parseManifest } from '../src/index.js';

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

  it('refuses unknown fields and names them', () => {
    const issues = issuesOf(
      TWO_SERVICES.replace('    port: 3000', '    port: 3000\n    replicas: 3'),
    );
    expect(issues).toEqual(['services.web.replicas: is not a known field']);
  });

  it('refuses a repeated route and names both services', () => {
    const issues = issuesOf(TWO_SERVICES.replace('route: /api', 'route: /'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^services: route "\/" is used by web and api/);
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
      [expect.stringMatching(/^services\.Web: is not a valid name: expected 2 to 31 lowercase/)],
    );
  });

  it('reports YAML errors by position without quoting the text', () => {
    const issues = issuesOf('name: shop\nenv:\n  A: "unterminated sk_live_value\n');
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join('\n')).toMatch(/line \d+, column \d+: not valid YAML/);
    expect(issues.join('\n')).not.toContain('sk_live_value');
    expect(issuesOf('name: a\nname: b\n').join('\n')).toMatch(/DUPLICATE_KEY/);
  });
});
