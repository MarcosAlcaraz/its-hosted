import { expect, it } from 'vitest';
import { PRODUCT_NAME } from '../src/index.js';

it('names the product', () => {
  expect(PRODUCT_NAME).toBe("It's Hosted");
});
