// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app.js';
import { preferredLanguage, TEXTS } from '../src/texts.js';
import { EVENT, fakeServer, refusal, SESSION, TOKEN } from './fake-server.js';

const PASSWORD = 'correct horse battery';

function browserLanguages(...languages: string[]): void {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
}

function openPanel(page = '') {
  window.location.hash = page;
  return { user: userEvent.setup(), ...render(<App />) };
}

function signedInPanel(page = '') {
  sessionStorage.setItem('its-hosted.session', SESSION);
  return openPanel(page);
}

beforeEach(() => browserLanguages('en-GB'));
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sign-in', () => {
  it('signs in with the keyboard, keeps the session in the tab only and signs out', async () => {
    const { calls } = fakeServer({ 'POST /session': () => [200, { session: SESSION }] });
    const { user } = openPanel();

    // The field has the focus already.
    await user.keyboard(`${PASSWORD}{Enter}`);

    expect(await screen.findByText('1.5 GiB free of 4 GiB')).toBeDefined();
    expect(screen.getByText('2 days, 3 hours')).toBeDefined();
    expect(calls).toEqual([
      ...[
        {
          method: 'POST',
          path: '/session',
          authorization: undefined,
          body: { password: PASSWORD },
        },
      ],
      { method: 'GET', path: '/server', authorization: `Bearer ${SESSION}`, body: undefined },
    ]);
    expect(Object.values({ ...sessionStorage })).toEqual([SESSION]);
    expect(localStorage).toHaveLength(0);
    expect(document.cookie).toBe('');

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeDefined();
    expect(sessionStorage).toHaveLength(0);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/session' });
  });

  it.each([
    ['a wrong password', [401, refusal('unauthorized')], 'The password is not correct.'],
    [
      'a wait of seconds',
      [429, refusal('too_many_attempts', { retryAfterSeconds: 59 })],
      'Too many attempts. Wait 59 seconds. If this was not you, or you cannot wait, run “its-hosted-admin owner setup” on the server.',
    ],
    [
      'a wait of minutes',
      [429, refusal('too_many_attempts', { retryAfterSeconds: 841 })],
      /Wait 15 minutes/,
    ],
    ['a failure', [500, refusal('internal')], /could not do it/],
    ['an error of the gateway', [502], /does not answer/],
  ] as const)('explains %s and lets the owner try again', async (_name, answer, text) => {
    const answers: [number, unknown?][] = [[...answer] as [number, unknown?]];
    fakeServer({ 'POST /session': () => answers.shift() ?? [200, { session: SESSION }] });
    const { user } = openPanel();

    await user.type(screen.getByLabelText('Password'), 'something{Enter}');

    const alert = await screen.findByRole('alert');
    if (typeof text === 'string') expect(alert.textContent).toBe(text);
    else expect(alert.textContent).toMatch(text);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Server' })).toBeDefined();
  });

  it('comes back when the session has ended, and says so', async () => {
    fakeServer({ 'GET /server': () => [401, refusal('unauthorized')] });
    signedInPanel();

    expect(await screen.findByText('Your session has ended. Sign in again.')).toBeDefined();
    expect(screen.getByLabelText('Password')).toBeDefined();
    expect(sessionStorage).toHaveLength(0);
  });

  it('says nothing of an ended session when a late answer arrives after signing out', async () => {
    const answers: (() => void)[] = [];
    fakeServer({
      'GET /server': () =>
        new Promise((resolve) => {
          answers.push(() => resolve([401, refusal('unauthorized')]));
        }),
    });
    const { user } = signedInPanel();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' });

    await act(async () => {
      for (const answer of answers) answer();
      // The answer passes through several promises before the page hears of it.
      await new Promise((resolve) => setImmediate(resolve));
    });

    expect(answers).toHaveLength(1);
    expect(screen.queryByText(/session has ended/i)).toBeNull();
  });

  it('stays signed in, and says so, when the server could not end the session', async () => {
    fakeServer({ 'DELETE /session': () => [500, refusal('internal')] });
    const { user } = signedInPanel();

    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/could not do it/);
    expect(sessionStorage).toHaveLength(1);
  });
});

describe('setup', () => {
  async function fill(password: string, repeated = password) {
    const { user } = openPanel();
    await user.click(screen.getByRole('button', { name: /First time here/ }));
    await user.type(screen.getByLabelText('Setup code'), 'ABCD-1234');
    await user.type(screen.getByLabelText('New password'), password);
    await user.type(screen.getByLabelText('Repeat the password'), repeated);
    await user.click(screen.getByRole('button', { name: 'Set password and sign in' }));
  }

  it('sets the password with the code and signs in', async () => {
    const { calls } = fakeServer({ 'POST /owner': () => [200, { session: SESSION }] });
    await fill(PASSWORD);

    expect(await screen.findByRole('heading', { name: 'Server' })).toBeDefined();
    expect(calls[0]).toMatchObject({
      path: '/owner',
      body: { code: 'ABCD-1234', password: PASSWORD },
    });
  });

  it('refuses a short password and two that differ before anything is sent', async () => {
    const { calls } = fakeServer();
    await fill('short');
    expect(screen.getByRole('alert').textContent).toMatch(/^12 to 128 characters/);
    cleanup();
    await fill(PASSWORD, `${PASSWORD}!`);
    expect(screen.getByRole('alert').textContent).toBe('The two passwords are not the same.');
    expect(calls).toEqual([]);
  });

  it('explains a code that does not work', async () => {
    fakeServer({ 'POST /owner': () => [401, refusal('unauthorized')] });
    await fill(PASSWORD);
    expect((await screen.findByRole('alert')).textContent).toMatch(/^The code is wrong, was used/);
  });
});

describe('languages', () => {
  it('uses Spanish when the browser prefers it, and keeps the change to English', async () => {
    browserLanguages('ca-ES', 'es-MX', 'en');
    fakeServer();
    const { user } = openPanel();

    expect(screen.getByRole('heading', { name: 'Entrar' })).toBeDefined();
    expect(document.documentElement.lang).toBe('es');
    await user.click(screen.getByRole('button', { name: /primera vez/ }));
    expect(screen.getByLabelText('Código de configuración')).toBeDefined();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Idioma' }), 'English');
    expect(screen.getByLabelText('Setup code')).toBeDefined();
    expect(document.documentElement.lang).toBe('en');
    cleanup();
    openPanel();
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeDefined();
  });

  it('falls back to English', () => {
    expect(preferredLanguage(['fr', 'de-DE'])).toBe('en');
    expect(preferredLanguage([])).toBe('en');
  });

  it('has no text of one language in the other', () => {
    const same = Object.entries(TEXTS.es)
      .filter(([key, text]) => typeof text === 'string' && text === TEXTS.en[key as 'server'])
      .map(([key]) => key);
    // The same word in both.
    expect(same).toEqual(['tokens']);
  });
});

describe('tokens', () => {
  const VALUE = `ih_${'a'.repeat(43)}`;

  it('shows the value of a new token once', async () => {
    const tokens = [TOKEN];
    const { calls } = fakeServer({
      'GET /tokens': () => [200, { tokens }],
      'POST /tokens': () => {
        const token = { ...TOKEN, id: 8, name: 'ci' };
        tokens.push(token);
        return [201, { value: VALUE, token }];
      },
    });
    const { user } = signedInPanel('tokens');

    await user.type(await screen.findByLabelText('Name'), 'ci');
    await user.click(screen.getByRole('radio', { name: 'Read and deploy' }));
    await user.click(screen.getByRole('button', { name: 'Create token' }));

    const value = await screen.findByLabelText<HTMLInputElement>('Token value');
    expect(value.value).toBe(VALUE);
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      name: 'ci',
      scope: 'deploy',
    });
    expect(await screen.findByRole('rowheader', { name: 'ci' })).toBeDefined();

    await user.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(JSON.stringify([{ ...sessionStorage }, { ...localStorage }])).not.toContain(VALUE);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('');
  });

  it('explains a name that is not valid or taken, and shows a token whose answer was lost', async () => {
    let answer: [number, unknown?] = [409, refusal('conflict')];
    const { calls } = fakeServer({ 'POST /tokens': () => answer });
    const { user } = signedInPanel('tokens');
    const name = await screen.findByLabelText('Name');

    await user.type(name, 'Not Valid{Enter}');
    expect(screen.getByRole('alert').textContent).toMatch(/^1 to 63 lowercase letters/);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);

    await user.clear(name);
    await user.type(name, 'laptop{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('An active token already has this name.'),
    );

    answer = [502];
    const lists = () => calls.filter((call) => call.path === '/tokens' && call.method === 'GET');
    const before = lists().length;
    await user.type(name, '{Enter}');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/does not answer/));
    expect(lists()).toHaveLength(before + 1);
  });

  it('revokes a token after asking, by its id', async () => {
    let revokedAt: string | null = null;
    const { calls } = fakeServer({
      'GET /tokens': () => [200, { tokens: [{ ...TOKEN, revokedAt }] }],
      'DELETE /tokens/7': () => {
        revokedAt = '2026-01-03T00:00:00.000Z';
        return [204];
      },
    });
    const { user } = signedInPanel('tokens');
    const revoke = await screen.findByRole('button', { name: 'Revoke laptop' });

    await user.click(revoke);
    // The way back has the focus.
    await user.keyboard('{Enter}');
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Revoke laptop' }));
    const question = screen.getByRole('group', { name: 'Revoke laptop' });
    expect(question.textContent).toContain('Revoke “laptop”?');
    await user.click(within(question).getByRole('button', { name: 'Revoke' }));

    expect(await screen.findByText('Revoked')).toBeDefined();
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  });
});

describe('audit log', () => {
  it('shows who did what, and hostile text as text', async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    fakeServer({
      'GET /audit': () => [
        200,
        {
          events: [
            { ...EVENT, id: 4, target: hostile },
            { ...EVENT, id: 3, tokenName: null },
            { ...EVENT, id: 2, source: 'panel', tokenName: null, outcome: 'succeeded' },
          ],
          older: null,
        },
      ],
    });
    signedInPanel('audit');

    const [, first, second, third] = await screen.findAllByRole('row');
    const cells = (row: HTMLElement | undefined) =>
      within(row as HTMLElement)
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(cells(first).slice(1)).toEqual(['laptop', 'app.deploy', hostile, 'Refused']);
    expect(cells(first)[0]).toMatch(/2 Jan 2026|Jan 2, 2026/);
    expect(cells(second)[1]).toBe('Client without a valid token');
    expect(cells(third).slice(1)).toEqual(['Panel', 'app.deploy', 'blog', 'Done']);
    expect(document.querySelector('img')).toBeNull();
  });

  it('goes to older pages and back', async () => {
    const pages: Record<string, [string, number | null]> = {
      '/audit': ['newest', 51],
      '/audit?before=51': ['middle', 1],
      '/audit?before=1': ['oldest', null],
    };
    fakeServer({
      'GET /audit': ({ path }) => {
        const [target, older] = pages[path] ?? ['wrong page', null];
        return [200, { events: [{ ...EVENT, target }], older }];
      },
    });
    const { user } = signedInPanel('audit');
    const press = (name: string) => user.click(screen.getByRole('button', { name }));

    expect(await screen.findByText('newest')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Newer' })).toBeNull();
    await press('Older');
    expect(await screen.findByText('middle')).toBeDefined();
    await press('Older');
    expect(await screen.findByText('oldest')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
    await press('Newer');
    expect(await screen.findByText('middle')).toBeDefined();
    await press('Newer');
    expect(await screen.findByText('newest')).toBeDefined();
  });

  it('says when it cannot be read, and tries again', async () => {
    let broken = true;
    fakeServer({
      'GET /audit': () =>
        broken ? [500, refusal('internal')] : [200, { events: [EVENT], older: null }],
    });
    const { user } = signedInPanel('audit');

    expect((await screen.findByRole('alert')).textContent).toMatch(/could not do it/);
    broken = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('blog')).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it('changes the page from the address and moves the focus to its title', async () => {
  fakeServer();
  const { user } = signedInPanel();
  await screen.findByRole('heading', { name: 'Server' });

  await user.click(screen.getByRole('link', { name: 'Tokens' }));

  const title = await screen.findByRole('heading', { name: 'Tokens' });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(screen.getByRole('link', { name: 'Tokens' }).getAttribute('aria-current')).toBe('page');
});
