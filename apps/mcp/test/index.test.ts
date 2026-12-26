import { expect, it } from 'vitest';
import { versionLine } from '../src/index.js';

it('resolves workspace packages from source', () => {
  expect(versionLine('1.2.3')).toBe("It's Hosted 1.2.3");
});
