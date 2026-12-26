import Docker from 'dockerode';
import { expect, it } from 'vitest';

it('reaches the Docker engine', async () => {
  const info = await new Docker().version();
  expect(info.Os).toBe('linux');
});
