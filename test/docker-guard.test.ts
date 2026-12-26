import { describe, expect, it } from 'vitest';
import { assertDisposableDocker } from './docker/guard.js';

describe('assertDisposableDocker', () => {
  it('refuses to run by default', () => {
    expect(() => assertDisposableDocker({})).toThrow(/disposable/);
  });

  it('accepts an engine marked as disposable', () => {
    expect(() => assertDisposableDocker({ ITS_HOSTED_DISPOSABLE_DOCKER: '1' })).not.toThrow();
  });
});
