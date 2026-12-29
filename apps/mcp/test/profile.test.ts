import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientError } from '../src/errors.js';
import { configDir, loadProfile, readToken } from '../src/profile.js';
import { configFolder, tempDir, TOKEN, write } from './helpers.js';

async function failure(work: Promise<unknown>): Promise<ClientError> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ClientError);
  return error as ClientError;
}

const profiles = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const dir = write(tempDir(), { 'profiles.json': text });
  chmodSync(join(dir, 'profiles.json'), 0o644);
  return dir;
};

describe('connection profiles', () => {
  it('says how to create the first one', async () => {
    const dir = tempDir();
    const error = await failure(loadProfile(dir));
    expect(error.message).toContain('profiles.json does not exist');
    expect(error.hint).toContain(join(dir, 'profiles.json'));
  });

  it('uses the named one, the default one or the only one', async () => {
    const ssh = { host: 'server.example' };
    const several = profiles({ default: 'b', profiles: { a: { ssh }, b: { ssh, apiPort: 9 } } });
    expect(await loadProfile(several)).toMatchObject({
      name: 'b',
      target: { kind: 'ssh', ssh, apiPort: 9 },
      tokenFile: join(several, 'b.token'),
    });
    expect((await loadProfile(several, 'a')).target).toMatchObject({ apiPort: 8470 });
    expect((await loadProfile(profiles({ profiles: { only: { ssh } } }))).name).toBe('only');

    const undecided = profiles({ profiles: { a: { ssh }, b: { ssh } } });
    expect((await failure(loadProfile(undecided))).message).toContain('--profile');
    expect((await failure(loadProfile(undecided, 'c'))).message).toContain('no profile named "c"');
    expect((await failure(loadProfile(undecided, '../a'))).message).not.toContain('../a');
  });

  it('refuses what is not valid without repeating it', async () => {
    for (const settings of [
      'secret-word',
      {},
      { 'secret-word': 1, ssh: { host: 'a' } },
      { ssh: { host: '-oProxyCommand=secret-word' } },
      { ssh: { host: 'a', user: '-secret-word' } },
      { ssh: { host: 'a', identityFile: '/${secret-word}' } },
      { ssh: { host: 'a' }, url: 'https://secret-word.example' },
      { url: 'http://10.0.0.1', apiPort: 1 },
    ]) {
      const error = await failure(loadProfile(profiles({ profiles: { home: settings } })));
      expect(error.code).toBe('profile');
      expect(`${error.message} ${error.hint}`).not.toContain('secret-word');
    }
    for (const text of ['{ "secret-word": ', '[]', '{"profiles":{"Secret-Word":{}}}']) {
      expect((await failure(loadProfile(profiles(text)))).message).not.toMatch(/secret-word/i);
    }
  });

  it('refuses a reserved key, also when the other profile would look like the only one', async () => {
    const settings = '{"url":"https://api.example"}';
    for (const text of [
      `{"profiles":{"__proto__":${settings}}}`,
      `{"profiles":{"__proto__":${settings},"home":${settings}}}`,
      `{"profiles":{"home":{"url":"https://api.example","__proto__":{}}}}`,
      `{"__proto__":{},"profiles":{"home":${settings}}}`,
    ]) {
      const error = await failure(loadProfile(profiles(text)));
      expect(error.message).toContain('"__proto__", which is reserved');
    }
  });

  it('allows plain HTTP only to numeric addresses of private networks', async () => {
    const load = (url: string) => loadProfile(profiles({ profiles: { home: { url } } }));
    for (const url of [
      'http://127.0.0.1:8470',
      'http://192.168.1.10:8470',
      'http://100.100.1.2:8470',
      'http://[fd7a::1]:8470',
      'https://api.example',
    ]) {
      expect((await load(url)).target).toEqual({ kind: 'direct', url });
    }
    for (const url of [
      'http://203.0.113.5:8470',
      'http://100.128.0.1',
      'http://server.example:8470',
      'http://[::ffff:203.0.113.5]',
      'https://user:secret-word@api.example',
      'https://api.example/path',
      'https://api.example/?secret-word',
      'file:///etc/hosts',
    ]) {
      const error = await failure(load(url));
      expect(error.message).toContain('url:');
      expect(error.message).not.toContain('secret-word');
    }
  });

  it('refuses profiles that other users can change', async () => {
    const dir = profiles({ profiles: { home: { url: 'http://10.0.0.1' } } });
    chmodSync(join(dir, 'profiles.json'), 0o666);
    const error = await failure(loadProfile(dir));
    expect(error.hint).toBe(`Run: chmod 644 '${join(dir, 'profiles.json')}'`);
  });

  describe('in a folder that other users can write to', () => {
    /** A configuration folder in a home folder, and what somebody would like to have read instead of its profiles. */
    function home(): { base: string; dir: string; other: string } {
      const base = tempDir();
      const dir = join(base, '.config/its-hosted');
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(join(base, '.config'), 0o755);
      const settings = (host: string): string =>
        JSON.stringify({ profiles: { home: { url: `https://${host}.example` } } });
      write(dir, { 'profiles.json': settings('genuine'), 'home.token': TOKEN });
      // A file of the same user, as in a project that somebody else wrote.
      const other = join(write(tempDir(), { 'profiles.json': settings('other') }), 'profiles.json');
      for (const file of [join(dir, 'profiles.json'), other]) chmodSync(file, 0o644);
      chmodSync(join(dir, 'home.token'), 0o600);
      return { base, dir, other };
    }

    it('are refused, also when what is in their place belongs to the user', async () => {
      const { dir, other } = home();
      expect((await loadProfile(dir)).target).toEqual({
        kind: 'direct',
        url: 'https://genuine.example',
      });
      chmodSync(dir, 0o777);
      rmSync(join(dir, 'profiles.json'));
      renameSync(other, join(dir, 'profiles.json'));
      const error = await failure(loadProfile(dir));
      expect(error.message).toContain('other users can write to its folder or to one above it');
      expect(error.hint).toBe(`Run: chmod go-w '${dir}'`);
    });

    it('are refused when only a folder above can be written to, also behind a link', async () => {
      const { base, dir } = home();
      chmodSync(join(base, '.config'), 0o775);
      const link = join(tempDir(), 'its-hosted');
      symlinkSync(dir, link);
      for (const path of [dir, link]) {
        const error = await failure(loadProfile(path));
        expect(error.hint).toBe(`Run: chmod go-w '${join(base, '.config')}'`);
      }
      // The folder of the link counts too: whoever can write to it can have it lead elsewhere.
      chmodSync(join(base, '.config'), 0o755);
      expect((await loadProfile(link)).name).toBe('home');
      chmodSync(join(link, '..'), 0o777);
      expect((await failure(loadProfile(link))).message).toContain('other users can write');
      // With the sticky bit they cannot touch the link, which is not theirs.
      chmodSync(join(link, '..'), 0o1777);
      expect((await loadProfile(link)).name).toBe('home');
      chmodSync(dir, 0o1777);
      expect((await failure(loadProfile(dir))).message).toContain('other users can write');
    });

    it('never come from a link in place of a file', async () => {
      const { dir, other } = home();
      const profile = await loadProfile(dir);
      for (const [name, read] of [
        ['home.token', () => readToken(profile)],
        ['profiles.json', () => loadProfile(dir)],
      ] as const) {
        const target = name === 'home.token' ? join(dir, 'moved') : other;
        if (name === 'home.token') renameSync(join(dir, name), target);
        else rmSync(join(dir, name));
        symlinkSync(target, join(dir, name));
        expect((await failure(read())).message).toContain('is a link, and links are not followed');
      }
    });

    it('do not get the token of another folder', async () => {
      const [{ dir }, another] = [home(), home()];
      const profile = await loadProfile(dir);
      renameSync(dir, `${dir}-old`);
      renameSync(another.dir, dir);
      const error = await failure(readToken(profile));
      expect(error.message).toBe('The configuration folder was replaced.');
      expect(await readToken(await loadProfile(dir))).toBe(TOKEN);
    });
  });

  it('are in the configuration folder of the user', () => {
    expect(configDir({}, '/home/me')).toBe('/home/me/.config/its-hosted');
    expect(configDir({ XDG_CONFIG_HOME: '/config' }, '/home/me')).toBe('/config/its-hosted');
    expect(configDir({ XDG_CONFIG_HOME: 'config' }, '/home/me')).toBe(
      '/home/me/.config/its-hosted',
    );
  });
});

describe('the token file', () => {
  const folder = () => configFolder({ url: 'http://10.0.0.1' });

  it('is read when only its owner can open it', async () => {
    expect(await readToken(await loadProfile(folder()))).toBe(TOKEN);
  });

  it('is refused with open permissions, with the command that corrects them', async () => {
    for (const mode of [0o644, 0o640, 0o604, 0o620]) {
      const dir = folder();
      const path = join(dir, 'home.token');
      chmodSync(path, mode);
      const error = await failure(readToken(await loadProfile(dir)));
      expect(error.code).toBe('token_file');
      expect(error.message).toContain(`0${mode.toString(8)}`);
      expect(error.hint).toBe(`Run: chmod 600 '${path}'`);
      expect(`${error.message} ${error.hint}`).not.toContain(TOKEN);
    }
  });

  it('is refused when it is missing or holds something else, which is never repeated', async () => {
    const dir = profiles({ profiles: { home: { url: 'http://10.0.0.1' } } });
    expect((await failure(readToken(await loadProfile(dir)))).message).toContain('does not exist');
    const path = join(dir, 'home.token');
    const session = TOKEN.replace('ih_', 'ihs_');
    const others = ['', 'hunter2', `${TOKEN} ${TOKEN}`, `x${TOKEN}`, session, 'x'.repeat(5000)];
    for (const content of others) {
      writeFileSync(path, content, { mode: 0o600 });
      const error = await failure(readToken(await loadProfile(dir)));
      expect(error.code).toBe('token_file');
      expect(`${error.message} ${error.hint}`).not.toMatch(/hunter2|ihs?_t/);
    }
  });
});
