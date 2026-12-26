import type { ServerConnection } from './connection.js';
import { ClientError, unexpected } from './errors.js';
import { readToken, type Profile } from './profile.js';

export interface CheckResult {
  name: 'profile' | 'token file' | 'connection' | 'token';
  status: 'ok' | 'failed' | 'skipped';
  message: string;
  hint?: string | undefined;
}

/**
 * Checks each step between this computer and the API, in order. After one fails, the steps that need it are skipped.
 * Nothing is changed on the server.
 */
export async function diagnose(connection: ServerConnection): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  /** Runs one check. `work` returns what later checks need, with what to say about it. */
  async function check<T>(
    name: CheckResult['name'],
    ready: boolean,
    work: () => Promise<{ value: T; message: string }>,
  ): Promise<T | undefined> {
    if (!ready) {
      results.push({ name, status: 'skipped', message: 'Needs the checks before it.' });
      return undefined;
    }
    try {
      const { value, message } = await work();
      results.push({ name, status: 'ok', message });
      return value;
    } catch (error) {
      const known = error instanceof ClientError;
      results.push({
        name,
        status: 'failed',
        message: known ? error.message : unexpected(error),
        hint: known ? error.hint : undefined,
      });
      return undefined;
    }
  }

  const profile = await check('profile', true, async () => {
    const value = await connection.profile();
    const how = value.target.kind === 'ssh' ? 'an SSH tunnel' : 'its address';
    return { value, message: `Profile "${value.name}" reaches the server through ${how}.` };
  });
  const isProtected = await check('token file', profile !== undefined, async () => {
    await readToken(profile as Profile);
    return { value: true, message: 'Only you can read it.' };
  });
  const isReached = await check('connection', profile !== undefined, async () => {
    await connection.check(profile as Profile);
    return { value: true, message: 'The API answers.' };
  });
  await check('token', isProtected === true && isReached === true, async () => {
    const { version } = await (await connection.api()).server();
    return {
      value: true,
      message: `The server accepts it and has version ${version}. To deploy, it needs the scope "deploy".`,
    };
  });
  return results;
}

const MARKS = { ok: 'ok     ', failed: 'FAILED ', skipped: 'skipped' } as const;

export function doctorText(results: readonly CheckResult[]): string {
  return results
    .flatMap(({ name, status, message, hint }) => [
      `${MARKS[status]}  ${name}: ${message}`,
      ...(hint === undefined ? [] : [`         ${hint}`]),
    ])
    .join('\n')
    .concat('\n');
}
