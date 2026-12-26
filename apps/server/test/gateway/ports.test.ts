import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/errors.js';
import { PortAllocator, parsePortRange } from '../../src/gateway/ports.js';
import { Store } from '../../src/store/store.js';
import { fakeClock } from '../helpers.js';

let store: Store;
beforeEach(() => {
  store = Store.open(':memory:');
});
afterEach(() => store.close());

function allocator(first: number, last: number): PortAllocator {
  return new PortAllocator(store, fakeClock(), { first, last });
}

describe('PortAllocator', () => {
  it('keeps the same port for an app across deploys', () => {
    const ports = allocator(20000, 20099);

    const first = ports.assign('blog');
    expect(ports.assign('shop')).toBe(20001);

    expect(first).toBe(20000);
    expect(ports.assign('blog')).toBe(first);
  });

  it('frees a port only when its app is deleted, and then reuses it', () => {
    const ports = allocator(20000, 20001);
    ports.assign('blog');
    ports.assign('shop');
    store.routing.setRoutes('blog', [{ path: '/', upstream: { host: 'web', port: 80 } }]);

    expect(ports.release('blog')).toBe(true);

    expect(store.routing.listRoutedApps()).toEqual([]);
    expect(ports.assign('wiki')).toBe(20000);
    expect(ports.portOf('shop')).toBe(20001);
  });

  it('fails with no_free_port when the range is used up, leaving other apps as they were', () => {
    const ports = allocator(20000, 20001);
    ports.assign('blog');
    ports.assign('shop');

    let caught: unknown;
    try {
      ports.assign('wiki');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ statusCode: 409, code: 'no_free_port' });
    expect(ports.portOf('wiki')).toBeUndefined();
    expect([ports.portOf('blog'), ports.portOf('shop')]).toEqual([20000, 20001]);
  });

  it('moves an app whose port is no longer in the range, never onto a port that another app holds', () => {
    allocator(20000, 20099).assign('blog');
    allocator(20000, 20099).assign('shop');

    expect(allocator(20001, 20010).assign('blog')).toBe(20002);
  });
});

describe('PortAllocator.reconcile', () => {
  it('moves every app outside the range, and none when the range has too few free ports', () => {
    const before = allocator(20000, 20099);
    before.assign('blog');
    before.assign('shop');
    before.assign('wiki');

    expect(() => allocator(20001, 20002).reconcile()).toThrow(
      expect.objectContaining({ code: 'no_free_port' }),
    );
    expect(store.routing.listPorts()).toEqual([
      { app: 'blog', port: 20000 },
      { app: 'shop', port: 20001 },
      { app: 'wiki', port: 20002 },
    ]);

    expect(allocator(20001, 20003).reconcile()).toBe(1);
    expect(store.routing.listPorts()).toEqual([
      { app: 'blog', port: 20003 },
      { app: 'shop', port: 20001 },
      { app: 'wiki', port: 20002 },
    ]);
  });
});

describe('parsePortRange', () => {
  it('accepts a range within the limits', () => {
    expect(parsePortRange('20000-20099')).toEqual({ first: 20000, last: 20099 });
  });

  it.each(['20000', '80-90', '20099-20000', '20000-70000', '20000-21000', '2e4-20099'])(
    'refuses %s',
    (text) => {
      expect(parsePortRange(text)).toBeUndefined();
    },
  );
});
