import { expect, it } from 'vitest';
import { PRODUCT_NAME } from '../src/index.js';

it('resolves the shared contracts', () => {
  expect(PRODUCT_NAME).toBe("It's Hosted");
});
