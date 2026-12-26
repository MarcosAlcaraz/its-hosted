import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { prepareServer } from '../../src/start.js';
import { fakeClock, fakeSystem, tempDir } from '../helpers.js';
import { FakeBuilder } from './fakes.js';

it('creates the instance id at the first start and keeps it afterwards', async () => {
  const config = loadConfig({ ITS_HOSTED_DATA_DIR: tempDir() });
  const ids: string[] = [];
  const builder = (instanceId: string) => {
    ids.push(instanceId);
    return new FakeBuilder();
  };
  for (let start = 0; start < 2; start += 1) {
    await prepareServer(config, { clock: fakeClock(), system: fakeSystem, builder }).close();
  }
  expect(ids[0]).toMatch(/^[0-9a-f]{16}$/);
  expect(ids[1]).toBe(ids[0]);
});
