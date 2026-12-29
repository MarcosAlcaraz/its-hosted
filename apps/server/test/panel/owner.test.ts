import { randomBytes, scryptSync } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { scryptHasher } from '../../src/panel/passwords.js';
import { MAX_WAITING } from '../../src/panel/queue.js';
import { fakeHasher, GATEWAY, PASSWORD, testPanel, type TestPanel } from './harness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const signIn = (test: TestPanel, password: string, address?: string) =>
  test.send('POST', '/session', { body: { password }, ...(address ? { address } : {}) });

const setUp = (test: TestPanel, code: string, password = PASSWORD, address?: string) =>
  test.send('POST', '/owner', { body: { code, password }, ...(address ? { address } : {}) });

async function works(test: TestPanel, session: string): Promise<boolean> {
  const { statusCode } = await test.send('GET', '/server', { session });
  if (statusCode !== 200) expect(statusCode).toBe(401);
  return statusCode === 200;
}

const attempts = (test: TestPanel) =>
  test.store.audit
    .list()
    .reverse()
    .map((r) => [r.source, r.action, r.outcome, r.status]);

it('stores a password as scrypt with its cost and a random salt', async () => {
  const stored = await scryptHasher.hash(PASSWORD);

  expect(stored).toMatch(/^scrypt\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  expect(await scryptHasher.verify(PASSWORD, stored)).toBe(true);
  // The stored cost and salt are used, whatever the present ones are. This cost is only for the test.
  const salt = randomBytes(16);
  const key = scryptSync(PASSWORD, salt, 32, { N: 16, r: 1, p: 1 });
  const cheap = `scrypt$16$1$1$${salt.toString('hex')}$${key.toString('hex')}`;
  expect(await scryptHasher.verify(PASSWORD, cheap)).toBe(true);
  expect(await scryptHasher.verify('another password', cheap)).toBe(false);
  await expect(scryptHasher.verify(PASSWORD, 'not a hash')).rejects.toThrow('not valid');
});

describe('setup code', () => {
  it('sets the password once, signs in and leaves only hashes', async () => {
    const test = testPanel();
    const code = test.newCode();

    const answer = await setUp(test, code.toLowerCase().replaceAll('-', ' '));

    expect(answer.statusCode).toBe(200);
    const { session } = answer.json() as { session: string };
    expect(await works(test, session)).toBe(true);
    // Used: the same code is now a wrong one.
    expect((await setUp(test, code, 'another password')).statusCode).toBe(401);
    expect((await signIn(test, PASSWORD)).statusCode).toBe(200);
    expect((await signIn(test, 'another password')).statusCode).toBe(401);

    const stored = JSON.stringify([
      test.store.owner.passwordHash(),
      test.store.owner.sessions(),
      test.store.audit.list(),
    ]);
    for (const secret of [PASSWORD, 'another password', session, code, code.replaceAll('-', '')]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('refuses an expired and a replaced code like a wrong one, and changes nothing', async () => {
    const test = testPanel();
    const replaced = test.newCode();
    const expired = test.newCode();
    const wrong = await setUp(test, 'AAAA');
    const answers = [await setUp(test, replaced)];
    test.clock.advance(15 * MINUTE);
    answers.push(await setUp(test, expired));

    for (const answer of answers) {
      expect(answer.statusCode).toBe(401);
      expect(answer.body).toBe(wrong.body);
    }
    expect(test.store.owner.passwordHash()).toBeUndefined();
    expect(test.store.owner.sessions()).toEqual([]);
  });

  it('ends every earlier session when it resets the password', async () => {
    const test = testPanel();
    const first = await test.signedIn();
    const second = (await signIn(test, PASSWORD)).json().session as string;

    const third = (await setUp(test, test.newCode(), 'a new password')).json().session as string;

    expect(await works(test, first)).toBe(false);
    expect(await works(test, second)).toBe(false);
    expect(await works(test, third)).toBe(true);
    expect((await signIn(test, PASSWORD)).statusCode).toBe(401);
  });

  it('works for one of two requests that use it at the same time', async () => {
    const test = testPanel();
    const code = test.newCode();

    const answers = await Promise.all([setUp(test, code, 'password number 1'), setUp(test, code)]);

    // The second one finds the code in use or, once the first has ended, used.
    expect(answers[0]?.statusCode).toBe(200);
    expect([401, 429]).toContain(answers[1]?.statusCode);
    expect((await signIn(test, 'password number 1')).statusCode).toBe(200);
  });

  it.each(['x'.repeat(11), 'ñ'.repeat(129), '🔑'.repeat(11)])(
    'refuses a password of the wrong length and keeps the code (%#)',
    async (password) => {
      const test = testPanel();
      const code = test.newCode();

      const refused = await setUp(test, code, password);

      expect(refused.statusCode).toBe(400);
      expect(refused.body).not.toContain(password);
      expect(test.store.audit.list()[0]?.input).toBeNull();
      expect((await setUp(test, code, '🔑'.repeat(12))).statusCode).toBe(200);
      // The same text, typed with separate accents.
      await setUp(test, test.newCode(), 'contraseña muy larga'.normalize('NFD'));
      expect((await signIn(test, 'contraseña muy larga')).statusCode).toBe(200);
    },
  );
});

describe('session', () => {
  it('ends after 12 hours without use', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    test.clock.advance(12 * HOUR - 1);
    expect(await works(test, session)).toBe(true);
    test.clock.advance(12 * HOUR - 1);
    expect(await works(test, session)).toBe(true);
    test.clock.advance(12 * HOUR);

    expect(await works(test, session)).toBe(false);
  });

  it('ends after 7 days, however much it is used', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    for (let hours = 0; hours < 7 * 24 - 8; hours += 8) {
      test.clock.advance(8 * HOUR);
      expect(await works(test, session)).toBe(true);
    }
    test.clock.advance(8 * HOUR);

    expect(await works(test, session)).toBe(false);
    // The next sign-in forgets it.
    await signIn(test, PASSWORD);
    expect(test.store.owner.sessions()).toHaveLength(1);
  });

  it('ends on sign-out, and the others stay', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    const other = (await signIn(test, PASSWORD)).json().session as string;

    expect((await test.send('DELETE', '/session', { session })).statusCode).toBe(204);

    expect(await works(test, session)).toBe(false);
    expect(await works(test, other)).toBe(true);
    expect((await test.send('DELETE', '/session', { session })).statusCode).toBe(401);
  });

  it('changes nothing when it ends while the request is on its way', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    // After the check of the session and before the change, as when the body is slow.
    const transaction = test.store.transaction.bind(test.store);
    vi.spyOn(test.store, 'transaction').mockImplementationOnce((work) => {
      test.store.owner.deleteSessions();
      return transaction(work);
    });

    const answer = await test.send('POST', '/tokens', {
      session,
      body: { name: 'laptop', scope: 'read' },
    });

    expect(answer.statusCode).toBe(401);
    expect(test.store.tokens.list()).toEqual([]);
    expect(attempts(test).at(-1)).toEqual(['panel', 'token.create', 'denied', 401]);
  });
});

describe('limit of attempts', () => {
  it('waits after 5 wrong passwords, twice as long after each other one, up to 15 minutes', async () => {
    const test = testPanel();
    await test.signedIn();
    for (let i = 0; i < 5; i++) expect((await signIn(test, 'wrong')).statusCode).toBe(401);

    for (const seconds of [60, 120, 240, 480, 900, 900]) {
      const refused = await signIn(test, PASSWORD);
      expect(refused.statusCode).toBe(429);
      expect(refused.headers['retry-after']).toBe(String(seconds));
      expect(refused.json().error).toMatchObject({
        code: 'too_many_attempts',
        retryAfterSeconds: seconds,
      });
      test.clock.advance(seconds * 1000 - 1);
      expect((await signIn(test, PASSWORD)).json().error.retryAfterSeconds).toBe(1);
      test.clock.advance(1);
      expect((await signIn(test, 'wrong')).statusCode).toBe(401);
    }
    test.clock.advance(15 * MINUTE);
    expect((await signIn(test, PASSWORD)).statusCode).toBe(200);
    // Signing in ends the count.
    expect((await signIn(test, 'wrong')).statusCode).toBe(401);
    expect((await signIn(test, PASSWORD)).statusCode).toBe(200);
  });

  it('counts attempts that arrive together', async () => {
    const test = testPanel();
    await test.signedIn();

    const together = Array.from({ length: 8 }, () => signIn(test, 'wrong'));
    const answers = (await Promise.all(together)).map((a) => a.statusCode);

    expect(answers).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
  });

  it('lets another address in while one waits', async () => {
    const test = testPanel();
    await test.signedIn();
    for (let i = 0; i < 5; i++) await signIn(test, 'wrong', '192.0.2.1');

    expect((await signIn(test, PASSWORD, '192.0.2.1')).statusCode).toBe(429);
    expect((await signIn(test, PASSWORD, '192.0.2.2')).statusCode).toBe(200);
  });

  it('is ended for a shared address by a new setup code, which works at once', async () => {
    const test = testPanel();
    await test.signedIn();
    for (let i = 0; i < 5; i++) await signIn(test, 'wrong');
    expect((await signIn(test, PASSWORD)).statusCode).toBe(429);

    const code = test.newCode();
    expect((await signIn(test, PASSWORD)).statusCode).toBe(200);

    // Neither wrong passwords nor wrong codes from the same address keep the right code out.
    for (let i = 0; i < 5; i++) {
      await signIn(test, 'wrong');
      expect((await setUp(test, 'AAAA')).statusCode).toBe(401);
    }
    expect((await setUp(test, 'AAAA')).statusCode).toBe(429);
    expect((await signIn(test, PASSWORD)).statusCode).toBe(429);
    expect((await setUp(test, code, 'a new password')).statusCode).toBe(200);
    expect((await signIn(test, 'a new password')).statusCode).toBe(200);
  });

  it('takes the address from the gateway only, and never one that is not an address', async () => {
    const test = testPanel();
    await test.signedIn();
    const from = (remoteAddress: string, forwarded: string) =>
      test.panel.inject({
        method: 'POST',
        url: '/panel/v1/session',
        remoteAddress,
        headers: { 'x-forwarded-for': forwarded },
        payload: { password: 'wrong' },
      });

    await from(GATEWAY, '192.0.2.7');
    await from('10.237.11.9', '192.0.2.8');
    await from(GATEWAY, '192.0.2.9, 192.0.2.10');

    const counted = (address: string) =>
      test.store.owner.attempts('password', address)?.failures ?? 0;
    expect(['192.0.2.7', '10.237.11.9', GATEWAY].map(counted)).toEqual([1, 1, 1]);
    expect(counted('192.0.2.8')).toBe(0);
  });

  it('forgets an address a day after its last failure', async () => {
    const test = testPanel();
    await signIn(test, 'wrong', '192.0.2.1');
    test.clock.advance(24 * HOUR + 1);
    await signIn(test, 'wrong', '192.0.2.2');

    expect(test.store.owner.attempts('password', '192.0.2.1')).toBeUndefined();
  });
});

describe('password computation', () => {
  /** Computations that wait until the test ends them. */
  function heldHasher() {
    const held: (() => void)[] = [];
    const hashed: string[] = [];
    let running = 0;
    let most = 0;
    const hold = async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => held.push(resolve));
      running--;
    };
    return {
      held,
      most: () => most,
      /** The passwords whose hash was computed. */
      hashed,
      /** Holds the checks of a password only. */
      hasher: {
        hash: fakeHasher.hash,
        verify: async (password: string, stored: string) => {
          await hold();
          return fakeHasher.verify(password, stored);
        },
      },
      /** Holds only the hash of a new password. */
      setupHasher: {
        hash: async (password: string) => {
          hashed.push(password);
          await hold();
          return fakeHasher.hash(password);
        },
        verify: fakeHasher.verify,
      },
    };
  }

  it('runs one at a time and refuses more than a few that wait', async () => {
    const { held, most, hasher } = heldHasher();
    const test = testPanel({ hasher });
    await test.signedIn();
    const addresses = Array.from({ length: MAX_WAITING + 2 }, (_, i) => `192.0.2.${i + 1}`);

    const answers = addresses.map((address) => signIn(test, PASSWORD, address));
    // The last one finds the queue full and is answered while the first still runs.
    const last = await answers.at(-1);
    expect(last?.statusCode).toBe(429);
    expect(last?.json().error.retryAfterSeconds).toBe(1);
    // A setup code does not depend on how many others wait.
    const reset = setUp(test, test.newCode(), 'a new password', '192.0.2.99');
    for (let done = 0; done <= MAX_WAITING; done++) {
      await vi.waitUntil(() => held.length > done);
      held[done]?.();
    }

    expect((await reset).statusCode).toBe(200);
    expect(most()).toBe(1);
    expect((await Promise.all(answers)).filter((a) => a.statusCode === 200)).toHaveLength(
      MAX_WAITING + 1,
    );
  });

  it('runs once for a setup code that many requests use, and leaves room for a new code', async () => {
    const { held, hashed, setupHasher } = heldHasher();
    const test = testPanel({ hasher: setupHasher });
    const code = test.newCode();

    const first = setUp(test, code, 'password number 1');
    await vi.waitUntil(() => held.length === 1);
    // Answered while the first is still computed, whatever address they come from.
    const others = await Promise.all(
      Array.from({ length: 30 }, (_, i) => setUp(test, code, PASSWORD, `192.0.2.${i + 1}`)),
    );
    expect(new Set(others.map((a) => a.statusCode))).toEqual(new Set([429]));
    expect(attempts(test)).toEqual(
      Array<unknown>(30).fill(['panel', 'owner.set_password', 'denied', 429]),
    );

    // Codes replaced while they wait are not computed, and the newest still works.
    const checked = vi.spyOn(test.store.owner, 'setupCode');
    const replaced = setUp(test, test.newCode(), 'password number 2');
    // A request is in the queue as soon as its code has been checked.
    await vi.waitUntil(() => checked.mock.calls.length === 1);
    const newest = test.newCode();
    const last = setUp(test, newest, 'password number 3');
    await vi.waitUntil(() => checked.mock.calls.length === 2);
    expect((await setUp(test, newest)).statusCode).toBe(429);
    held[0]?.();
    await vi.waitUntil(() => held.length === 2);
    held[1]?.();

    const answers = await Promise.all([first, replaced, last]);
    expect(answers.map((a) => a.statusCode)).toEqual([401, 401, 200]);
    expect(hashed).toEqual(['password number 1', 'password number 3']);
    expect((await signIn(test, 'password number 3')).statusCode).toBe(200);
  });

  it('can be repeated with the same code when it fails', async () => {
    const hash = vi.fn(fakeHasher.hash).mockRejectedValueOnce(new Error('no memory'));
    const test = testPanel({ hasher: { ...fakeHasher, hash } });
    const code = test.newCode();

    expect((await setUp(test, code)).statusCode).toBe(500);
    expect((await setUp(test, code)).statusCode).toBe(200);
  });

  it('ends before the panel has closed, and nothing else starts', async () => {
    const { held, hasher } = heldHasher();
    const test = testPanel({ hasher });
    await test.signedIn();
    const running = signIn(test, PASSWORD);
    const waiting = signIn(test, PASSWORD);
    await vi.waitUntil(() => held.length === 1);
    let closed = false;
    const closing = test.panel.close().then(() => (closed = true));
    await turn();
    expect(closed).toBe(false);

    held[0]?.();
    await closing;

    expect((await running).statusCode).toBe(200);
    expect((await waiting).statusCode).toBe(503);
    expect(held).toHaveLength(1);
  });
});

describe('audit records of the owner', () => {
  it('has each sign-in and each refused attempt with source panel and nothing that was typed', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    await signIn(test, 'my other password');
    await setUp(test, 'WRONG-CODE');
    for (let i = 0; i < 4; i++) await signIn(test, 'my other password');
    await signIn(test, PASSWORD);
    await test.send('DELETE', '/session', { session });

    expect(attempts(test)).toEqual([
      ['panel', 'owner.set_password', 'succeeded', 200],
      ['panel', 'owner.sign_in', 'denied', 401],
      ['panel', 'owner.set_password', 'denied', 401],
      ...Array<unknown>(4).fill(['panel', 'owner.sign_in', 'denied', 401]),
      ['panel', 'owner.sign_in', 'denied', 429],
      ['panel', 'owner.sign_out', 'succeeded', 204],
    ]);
    const records = JSON.stringify(test.store.audit.list());
    for (const typed of ['my other password', 'WRONG-CODE', PASSWORD, session]) {
      expect(records).not.toContain(typed);
    }
    expect(test.store.audit.list().every((r) => r.tokenName === null)).toBe(true);
  });

  it('gives no session and tells nothing about the password when the record cannot be written', async () => {
    const test = testPanel();
    await test.signedIn();
    vi.spyOn(test.store.audit, 'append').mockImplementation(() => {
      throw new Error('disk I/O error');
    });

    const answers = [await signIn(test, PASSWORD), await signIn(test, 'wrong')];

    expect(answers.map((a) => a.statusCode)).toEqual([500, 500]);
    expect(answers[0]?.body).toBe(answers[1]?.body);
    expect(test.store.owner.sessions()).toHaveLength(1);
  });
});
