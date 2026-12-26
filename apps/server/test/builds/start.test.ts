import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { openDataStore, prepareServer } from '../../src/start.js';
import { fakeClock, fakeSystem, tempDir } from '../helpers.js';
import { FakeBuilder } from './fakes.js';

it('gives the builder the stored id of the installation, at every start', async () => {
  const config = loadConfig({ ITS_HOSTED_DATA_DIR: tempDir() });
  const ids: string[] = [];
  const builder = (instanceId: string) => {
    ids.push(instanceId);
    return new FakeBuilder();
  };
  for (let start = 0; start < 2; start += 1) {
    await prepareServer(config, { clock: fakeClock(), system: fakeSystem, builder }).close();
  }
  // The same id as in the labels of networks and containers.
  const store = openDataStore(config.dataDir);
  expect(ids).toEqual([store.installation.instanceId(), store.installation.instanceId()]);
  store.close();
});
