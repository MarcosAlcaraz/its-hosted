import { describe, expect, it } from 'vitest';
import {
  ContainerPolicy,
  EngineError,
  LABELS,
  assertSafeDefinition,
  generateInstanceId,
  networkName,
  ownLabels,
  serviceAlias,
  type ContainerDefinition,
  type EngineErrorCode,
} from '../../src/engine/index.js';

const MIB = 1024 * 1024;
const instanceId = generateInstanceId();
const policy = new ContainerPolicy(instanceId);
const base = { app: 'shop', release: 'r1', service: 'web', image: 'shop-web:1' };

function codeOf(run: () => unknown): EngineErrorCode | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof EngineError) return error.code;
    throw error;
  }
  return undefined;
}

describe('ContainerPolicy defaults', () => {
  const definition = policy.build(base);
  const host = definition.HostConfig;

  it('sets 512 MiB of memory without extra swap, 1 CPU and 256 PIDs', () => {
    expect(host.Memory).toBe(512 * MIB);
    expect(host.MemorySwap).toBe(512 * MIB);
    expect(host.NanoCpus).toBe(1_000_000_000);
    expect(host.PidsLimit).toBe(256);
  });

  it('sets no-new-privileges and drops every capability except the reduced list', () => {
    expect(host.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(host.CapDrop).toEqual(['ALL']);
    expect(host.CapAdd).toEqual([
      'CHOWN',
      'DAC_OVERRIDE',
      'FOWNER',
      'SETGID',
      'SETUID',
      'NET_BIND_SERVICE',
    ]);
  });

  it('rotates logs with the local driver: 10 MiB per file, 3 files', () => {
    expect(host.LogConfig).toEqual({
      Type: 'local',
      Config: { 'max-size': '10m', 'max-file': '3' },
    });
  });

  it('is unprivileged, publishes no ports and keeps private namespaces', () => {
    expect(host.Privileged).toBe(false);
    expect(host.PublishAllPorts).toBe(false);
    expect(host.PortBindings).toEqual({});
    expect(host.IpcMode).toBe('private');
    expect(host.CgroupnsMode).toBe('private');
    expect(host.RestartPolicy).toEqual({ Name: 'on-failure', MaximumRetryCount: 5 });
    expect(host).not.toHaveProperty('PidMode');
    expect(host).not.toHaveProperty('Binds');
    expect(host).not.toHaveProperty('Mounts');
    expect(host).not.toHaveProperty('Devices');
  });

  it('joins only its release network, reachable by service name and by its alias', () => {
    const network = networkName(instanceId, 'shop', 'r1');
    expect(host.NetworkMode).toBe(network);
    expect(definition.NetworkingConfig.EndpointsConfig).toEqual({
      [network]: { Aliases: ['web', serviceAlias(instanceId, 'shop', 'r1', 'web')] },
    });
  });

  it('gives each service an alias that fits in one DNS label, also with the longest names', () => {
    const long = (letter: string) => letter.repeat(40);
    const alias = serviceAlias(instanceId, long('a'), long('b'), long('c'));

    expect(alias).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
    expect(alias).toHaveLength(60);
    expect(serviceAlias(instanceId, long('a'), long('b'), long('c'))).toBe(alias);
    // Scopes that a plain join would mix up get different aliases.
    expect(serviceAlias(instanceId, 'shop-api', 'r1', 'web')).not.toBe(
      serviceAlias(instanceId, 'shop', 'api-r1', 'web'),
    );
    expect(serviceAlias(generateInstanceId(), 'shop', 'r1', 'web')).not.toBe(
      serviceAlias(instanceId, 'shop', 'r1', 'web'),
    );
  });

  it('carries the ownership labels and a name scoped to the installation', () => {
    expect(definition.Labels).toEqual(
      ownLabels(instanceId, { app: 'shop', release: 'r1', service: 'web' }),
    );
    expect(definition.name).toBe(`its-hosted-${instanceId}_shop_r1_web`);
  });

  it('passes command, environment and the exposed port through', () => {
    const custom = policy.build({
      ...base,
      command: ['node', 'server.js'],
      env: { MODE: 'production' },
      port: 3000,
    });
    expect(custom.Cmd).toEqual(['node', 'server.js']);
    expect(custom.Env).toEqual(['MODE=production']);
    expect(custom.ExposedPorts).toEqual({ '3000/tcp': {} });
    expect(custom.HostConfig.PortBindings).toEqual({});
  });
});

describe('ContainerPolicy errors', () => {
  it('never repeat a key or value the caller sent', () => {
    const inputs = [
      { ...base, 's3cret-key': 'x' },
      { ...base, env: { 's3cret-key': 'x' } },
      { ...base, env: { KEY: 's3cret\0' } },
      { ...base, resources: { 's3cret-key': 1 } },
      { ...base, image: 's3cret image' },
    ];
    for (const input of inputs) {
      let error: unknown;
      try {
        policy.build(input);
      } catch (reason) {
        error = reason;
      }
      expect(error).toMatchObject({ code: 'invalid_spec' });
      expect((error as Error).message).not.toContain('s3cret');
    }
  });
});

describe('ContainerPolicy resources', () => {
  it('applies requested resources within the maximum', () => {
    const host = policy.build({
      ...base,
      resources: { memoryMiB: 1024, cpus: 0.5, pids: 64 },
    }).HostConfig;
    expect(host.Memory).toBe(1024 * MIB);
    expect(host.NanoCpus).toBe(500_000_000);
    expect(host.PidsLimit).toBe(64);
  });

  it.each([
    ['memory', { memoryMiB: 4096 }],
    ['CPU', { cpus: 4 }],
    ['PIDs', { pids: 100_000 }],
  ])('refuses more %s than the maximum with limit_exceeded', (_label, resources) => {
    expect(codeOf(() => policy.build({ ...base, resources }))).toBe('limit_exceeded');
  });

  it('uses configured defaults and maximums', () => {
    const custom = new ContainerPolicy(instanceId, {
      defaults: { memoryMiB: 128 },
      maximums: { memoryMiB: 256 },
    });
    expect(custom.build(base).HostConfig.Memory).toBe(128 * MIB);
    expect(codeOf(() => custom.build({ ...base, resources: { memoryMiB: 512 } }))).toBe(
      'limit_exceeded',
    );
  });

  it('refuses defaults above the maximum and limits below the minimum', () => {
    expect(() => new ContainerPolicy(instanceId, { defaults: { memoryMiB: 4096 } })).toThrow(
      RangeError,
    );
    expect(() => new ContainerPolicy(instanceId, { maximums: { pids: 0 } })).toThrow(RangeError);
  });
});

describe('ContainerPolicy input', () => {
  it.each([
    ['privileged', { privileged: true }],
    ['host network', { network: 'host' }],
    ['host PID namespace', { pid: 'host' }],
    ['host IPC namespace', { ipc: 'host' }],
    ['host bind mount', { volumes: ['/etc:/etc'] }],
    ['Docker socket', { binds: ['/var/run/docker.sock:/var/run/docker.sock'] }],
    ['device', { devices: ['/dev/sda'] }],
    ['published port', { ports: ['80:80'] }],
    ['added capability', { capAdd: ['SYS_ADMIN'] }],
    ['security option', { securityOpt: ['seccomp=unconfined'] }],
    ['raw host config', { HostConfig: { Privileged: true } }],
    ['unknown resource', { resources: { swapMiB: 1 } }],
  ])('refuses a %s option with invalid_spec', (_label, extra) => {
    expect(codeOf(() => policy.build({ ...base, ...extra }))).toBe('invalid_spec');
  });

  it.each([
    ['app name with a path', { app: '../etc' }],
    ['uppercase service', { service: 'Web' }],
    ['image with spaces', { image: 'shop web' }],
    ['environment key with "="', { env: { 'A=B': 'x' } }],
    ['port out of range', { port: 70_000 }],
  ])('refuses an %s', (_label, extra) => {
    expect(codeOf(() => policy.build({ ...base, ...extra }))).toBe('invalid_spec');
  });

  it('never puts environment values in error messages', () => {
    try {
      policy.build({ ...base, env: { TOKEN: 'secret-value\0' } });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-value');
    }
  });
});

describe('ContainerPolicy network binding', () => {
  const id = 'a'.repeat(64);

  it('joins the checked network by id and records the id in a label', () => {
    const bound = policy.bindNetwork(policy.build(base), id);
    expect(bound.HostConfig.NetworkMode).toBe(id);
    expect(bound.NetworkingConfig.EndpointsConfig).toEqual({
      [id]: { Aliases: ['web', serviceAlias(instanceId, 'shop', 'r1', 'web')], NetworkID: id },
    });
    expect(bound.Labels[LABELS.network]).toBe(id);
  });

  it.each([['host'], ['bridge'], ['A'.repeat(64)], ['a'.repeat(63)]])(
    'refuses %s as a network id',
    (value) => {
      expect(codeOf(() => policy.bindNetwork(policy.build(base), value))).toBe('unsafe_definition');
    },
  );

  it('refuses a bound definition that joins another network than its label', () => {
    const bound = policy.bindNetwork(policy.build(base), id);
    bound.Labels[LABELS.network] = 'b'.repeat(64);
    expect(codeOf(() => assertSafeDefinition(bound, instanceId))).toBe('unsafe_definition');
  });

  it('refuses a bound endpoint that does not pin the network id', () => {
    for (const pinned of [{}, { NetworkID: '' }, { NetworkID: 'b'.repeat(64) }]) {
      const bound = policy.bindNetwork(policy.build(base), id);
      bound.NetworkingConfig.EndpointsConfig[id] = {
        Aliases: ['web', serviceAlias(instanceId, 'shop', 'r1', 'web')],
        ...pinned,
      };
      expect(codeOf(() => assertSafeDefinition(bound, instanceId))).toBe('unsafe_definition');
    }
  });
});

describe('assertSafeDefinition', () => {
  const safe = (): ContainerDefinition => structuredClone(policy.build(base));
  type Mutation = (definition: Record<string, unknown> & ContainerDefinition) => void;
  const hostConfig = (d: ContainerDefinition) => d.HostConfig as unknown as Record<string, unknown>;

  it('accepts what the policy produces', () => {
    expect(() => assertSafeDefinition(safe(), instanceId)).not.toThrow();
  });

  it.each<[string, Mutation]>([
    ['privileged mode', (d) => (hostConfig(d)['Privileged'] = true)],
    ['host network', (d) => (hostConfig(d)['NetworkMode'] = 'host')],
    ['another network', (d) => (hostConfig(d)['NetworkMode'] = 'bridge')],
    [
      "another service's alias",
      (d) => {
        const endpoint = Object.values(d.NetworkingConfig.EndpointsConfig)[0];
        if (endpoint) endpoint.Aliases = ['web', serviceAlias(instanceId, 'shop', 'r1', 'api')];
      },
    ],
    [
      'an extra network alias',
      (d) => Object.values(d.NetworkingConfig.EndpointsConfig)[0]?.Aliases.push('api'),
    ],
    [
      'an extra network endpoint',
      (d) => (d.NetworkingConfig.EndpointsConfig['bridge'] = { Aliases: [] }),
    ],
    ['host PID namespace', (d) => (hostConfig(d)['PidMode'] = 'host')],
    ['host IPC namespace', (d) => (hostConfig(d)['IpcMode'] = 'host')],
    ['host cgroup namespace', (d) => (hostConfig(d)['CgroupnsMode'] = 'host')],
    ['host UTS namespace', (d) => (hostConfig(d)['UTSMode'] = 'host')],
    ['host user namespace', (d) => (hostConfig(d)['UsernsMode'] = 'host')],
    ['host bind mounts', (d) => (hostConfig(d)['Binds'] = ['/:/host'])],
    [
      'the Docker socket',
      (d) =>
        (hostConfig(d)['Mounts'] = [
          { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' },
        ]),
    ],
    ['anonymous volumes', (d) => (d['Volumes'] = { '/data': {} })],
    ['volumes from another container', (d) => (hostConfig(d)['VolumesFrom'] = ['other'])],
    ['devices', (d) => (hostConfig(d)['Devices'] = [{ PathOnHost: '/dev/sda' }])],
    ['device requests', (d) => (hostConfig(d)['DeviceRequests'] = [{ Count: -1 }])],
    ['published ports', (d) => (hostConfig(d)['PortBindings'] = { '80/tcp': [{}] })],
    ['publish all ports', (d) => (hostConfig(d)['PublishAllPorts'] = true)],
    ['an added capability', (d) => d.HostConfig.CapAdd.push('SYS_ADMIN')],
    ['capabilities not dropped', (d) => (hostConfig(d)['CapDrop'] = [])],
    ['no no-new-privileges', (d) => (hostConfig(d)['SecurityOpt'] = [])],
    ['an unconfined profile', (d) => d.HostConfig.SecurityOpt.push('seccomp=unconfined' as never)],
    ['sysctls', (d) => (hostConfig(d)['Sysctls'] = { 'net.ipv4.ip_forward': '1' })],
    ['a missing memory limit', (d) => delete hostConfig(d)['Memory']],
    ['memory above the maximum', (d) => (d.HostConfig.Memory = 1024 * 1024 * MIB)],
    ['unlimited swap', (d) => (d.HostConfig.MemorySwap = -1)],
    ['a missing CPU limit', (d) => (d.HostConfig.NanoCpus = 0)],
    ['a missing PID limit', (d) => (d.HostConfig.PidsLimit = -1)],
    ['unrotated logs', (d) => (hostConfig(d)['LogConfig'] = { Type: 'json-file', Config: {} })],
    ['no ownership label', (d) => (d.Labels = {})],
    ['another installation label', (d) => (d.Labels = ownLabels(generateInstanceId()))],
  ])('refuses %s', (_label, mutate) => {
    const definition = safe() as Record<string, unknown> & ContainerDefinition;
    mutate(definition);
    expect(codeOf(() => assertSafeDefinition(definition, instanceId))).toBe('unsafe_definition');
  });
});
