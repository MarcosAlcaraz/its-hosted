import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compose, freePort, PRIVATE_BIND, PROJECT } from '../gateway/compose-stack.docker.js';

// The whole installation as the guide starts it, with the image of deploy/Dockerfile, for the tests of the panel.
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const SERVER_IMAGE = `${PROJECT}/server`;
export const PANEL_PORT = 8471;
const run = promisify(execFile);

export interface Installation {
  /** Publishes the panel and the private ports on another address, as after a change of `ITS_HOSTED_PRIVATE_BIND`. */
  moveTo(privateBind: string): Promise<void>;
  panelUrl(): string;
  /** Runs a command in the container of the server and returns what it printed. */
  exec(...command: string[]): Promise<string>;
  /** What `its-hosted-admin owner setup` prints for the owner. */
  newCode(): Promise<string>;
  remove(): Promise<void>;
}

export async function install(): Promise<Installation> {
  const env = {
    ITS_HOSTED_SERVER_IMAGE: SERVER_IMAGE,
    ITS_HOSTED_API_PORT: String(await freePort()),
  };
  let privateBind = PRIVATE_BIND;
  const panelUrl = (): string => `http://${privateBind}:${PANEL_PORT}`;
  const start = async (): Promise<void> => {
    await compose(['up', '--detach'], { privateBind, env });
    await untilAnswers(panelUrl());
  };
  const exec = async (...command: string[]): Promise<string> =>
    (await compose(['exec', '--no-TTY', 'server', ...command], { privateBind, env })).stdout.trim();
  const remove = async (): Promise<void> => {
    await compose(['down', '--volumes', '--timeout', '1'], { privateBind, env });
    await run('docker', ['image', 'rm', '--force', SERVER_IMAGE]).catch(() => {});
  };

  await run('docker', [
    ...['build', '--quiet', '-f', join(ROOT, 'deploy/Dockerfile'), '-t', SERVER_IMAGE, ROOT],
  ]);
  try {
    await start();
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    moveTo: async (address) => {
      privateBind = address;
      await start();
    },
    panelUrl,
    exec,
    newCode: () => exec('its-hosted-admin', 'owner', 'setup'),
    remove,
  };
}

async function untilAnswers(url: string): Promise<void> {
  const end = Date.now() + 90_000;
  for (;;) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (answer.ok) return;
      throw new Error(`The panel answered ${answer.status}.`);
    } catch (error) {
      if (Date.now() > end) throw error;
      await delay(500);
    }
  }
}
