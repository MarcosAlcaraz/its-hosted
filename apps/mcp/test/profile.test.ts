import { chmodSync, writeFileSync } from 'node:fs';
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
    expect(await loadProfile(several)).toEqual({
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
    for (const content of ['', 'hunter2', `${TOKEN} ${TOKEN}`, `x${TOKEN}`, 'x'.repeat(5000)]) {
      writeFileSync(path, content, { mode: 0o600 });
      const error = await failure(readToken(await loadProfile(dir)));
      expect(error.code).toBe('token_file');
      expect(`${error.message} ${error.hint}`).not.toMatch(/hunter2|ih_t/);
    }
  });
});
