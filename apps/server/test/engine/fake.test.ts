import { describe, expect, it } from 'vitest';
import {
  FakeContainerEngine,
  FakeDockerHost,
  generateInstanceId,
  ownLabels,
} from '../../src/engine/index.js';
import { describeEngineContract, expectEngineError } from './contract.js';

describeEngineContract('fake', async () => {
  const host = new FakeDockerHost();
  const engine = new FakeContainerEngine({ instanceId: generateInstanceId(), host });
  return {
    engine,
    image: 'busybox:latest',
    command: ['sleep', '300'],
    hostContainer: async (labels) => host.addContainer(labels ? { labels } : {}),
    containerExists: async (id) => host.hasContainer(id),
    hostNetwork: async (options) => host.addNetwork(options),
    networkExists: async (id) => host.hasNetwork(id),
    hostVolume: async (labels) => host.addVolume(labels ? { labels } : {}),
    volumeExists: async (name) => host.hasVolume(name),
    hostImage: async (labels) => host.addImage(labels ? { labels } : {}),
    imageExists: async (id) => host.hasImage(id),
    cleanup: async () => {},
  };
});

describe('FakeContainerEngine', () => {
  it('keeps two installations on one host apart', async () => {
    const host = new FakeDockerHost();
    const first = new FakeContainerEngine({ instanceId: generateInstanceId(), host });
    const second = new FakeContainerEngine({ instanceId: generateInstanceId(), host });

    await first.createNetwork({ app: 'shop', release: 'r1' });
    const container = await first.createService({
      app: 'shop',
      release: 'r1',
      service: 'web',
      image: 'shop-web:1',
    });

    expect(await second.listContainers()).toEqual([]);
    expect(await second.listNetworks()).toEqual([]);
    await expectEngineError(second.removeContainer(container.id), 'not_owned');
    expect(host.hasContainer(container.id)).toBe(true);
  });

  it('stores the policy definition for each container', async () => {
    const engine = new FakeContainerEngine({ instanceId: generateInstanceId() });
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const container = await engine.createService({
      app: 'shop',
      release: 'r1',
      service: 'web',
      image: 'shop-web:1',
      env: { TOKEN: 'value' },
    });

    const definition = engine.host.definitionOf(container.id);
    expect(definition?.Labels).toEqual(
      ownLabels(engine.instanceId, { app: 'shop', release: 'r1', service: 'web' }),
    );
    expect(definition?.HostConfig.Privileged).toBe(false);
  });

  it('applies configured maximums', async () => {
    const engine = new FakeContainerEngine({
      instanceId: generateInstanceId(),
      maximums: { memoryMiB: 512 },
    });
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    await expectEngineError(
      engine.createService({
        app: 'shop',
        release: 'r1',
        service: 'web',
        image: 'shop-web:1',
        resources: { memoryMiB: 1024 },
      }),
      'limit_exceeded',
    );
    expect(await engine.listContainers()).toEqual([]);
  });

  it('refuses an invalid instance id', () => {
    expect(() => new FakeContainerEngine({ instanceId: 'not-an-id' })).toThrow(/instance id/);
  });
});
