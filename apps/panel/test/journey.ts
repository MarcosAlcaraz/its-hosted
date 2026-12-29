import type { Locator, Page } from 'playwright';
import { expect } from 'vitest';

const PASSWORD = 'correct horse battery';

export interface Journey {
  /** The origin of the panel. */
  url: string;
  /** Another origin at the same address, as an app has. Its requests are checked by the test. */
  appUrl: string;
  newCode: () => Promise<string>;
}

/** Sets the password, signs in and signs out as the owner does on a phone, with the keyboard alone. */
export async function ownerJourney(page: Page, { url, appUrl, newCode }: Journey): Promise<void> {
  const problems: string[] = [];
  const origins = new Set<string>();
  page.on('request', (request) => origins.add(new URL(request.url()).origin));
  // What the Content-Security-Policy refuses is reported here too.
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));

  /** Moves the focus with the keyboard until it is on the element, as somebody without a mouse does. */
  const reach = async (target: Locator): Promise<void> => {
    await target.waitFor();
    for (let steps = 0; steps < 30; steps++) {
      if (await target.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press('Tab');
    }
    throw new Error('The keyboard does not reach the element.');
  };
  const press = async (role: 'button' | 'link', name: string | RegExp): Promise<void> => {
    await reach(page.getByRole(role, { name }));
    await page.keyboard.press('Enter');
  };
  const type = async (label: string, text: string): Promise<void> => {
    await reach(page.getByLabel(label));
    await page.keyboard.type(text);
  };
  const shows = async (title: string): Promise<void> => {
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  };

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(url);
  await press('button', /First time here/);
  await shows('Set the password');
  await type('Setup code', await newCode());
  await type('New password', PASSWORD);
  await type('Repeat the password', PASSWORD);
  await page.keyboard.press('Enter');
  await shows('Server');
  await page
    .getByText(/GiB free of/)
    .first()
    .waitFor();

  await press('link', 'Tokens');
  await shows('Tokens');
  await type('Name', 'laptop');
  await press('button', 'Create token');
  const value = await page.getByLabel('Token value').inputValue();
  expect(value).toMatch(/^ih_/);
  await press('button', 'I have stored it');
  await page.getByRole('rowheader', { name: 'laptop' }).waitFor();
  await press('link', 'Audit log');
  await page.getByText('token.create').waitFor();
  await shows('Audit log');
  expect(await page.content()).not.toContain(value);

  // An app at the same address on another port gets nothing of the session.
  const session = await page.evaluate(() => sessionStorage.getItem('its-hosted.session'));
  expect(session).toMatch(/^ihs_/);
  expect(await page.context().cookies()).toEqual([]);
  const app = await page.context().newPage();
  await app.goto(appUrl);
  expect(
    await app.evaluate(() => [document.cookie, sessionStorage.length, localStorage.length]),
  ).toEqual(['', 0, 0]);
  await app.close();

  await press('button', 'Sign out');
  await shows('Sign in');
  const status = await page.evaluate(
    async (value) =>
      (await fetch('/panel/v1/server', { headers: { authorization: `Bearer ${value}` } })).status,
    session,
  );
  expect(status).toBe(401);
  // The browser reports that refused request. Nothing else went wrong.
  expect(problems.splice(0)).toEqual([expect.stringContaining('401')]);

  await page.reload();
  await type('Password', PASSWORD);
  await page.keyboard.press('Enter');
  // The panel is still on the page that the address names.
  await shows('Audit log');
  await press('button', 'Sign out');
  await shows('Sign in');

  expect(problems).toEqual([]);
  expect([...origins]).toEqual([new URL(url).origin]);
}
