import { SCOPES, type Scope } from '@its-hosted/contracts';
import { Command, CommanderError, Option } from 'commander';
import { z } from 'zod';
import { systemClock, type Clock } from './clock.js';
import { ConfigError, loadConfig } from './config.js';
import { openDataStore } from './start.js';
import type { AuditOutcome } from './store/audit.js';
import type { Store } from './store/store.js';
import type { TokenRecord } from './store/tokens.js';
import { TokenNameSchema, TokenNameTakenError, TokenService } from './tokens.js';

export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  clock?: Clock;
}

/** Raised by a command to stop with a message and a non-zero exit code. */
class CliFailure extends Error {
  override readonly name = 'CliFailure';
}

/**
 * The admin CLI, run inside the server container. Admin actions are only available here, never
 * over HTTP. Returns the exit code.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const clock = io.clock ?? systemClock;
  let store: Store | undefined;
  const openStore = (): Store => {
    store ??= openDataStore(loadConfig(io.env).dataDir);
    return store;
  };
  const record = (action: string, target: string, outcome: AuditOutcome, input: unknown): void => {
    openStore().audit.append({
      time: clock.now().toISOString(),
      source: 'cli',
      tokenName: null,
      action,
      target,
      outcome,
      status: null,
      input,
    });
  };

  const program = new Command('its-hosted-admin')
    .description("Administer It's Hosted from inside the server container.")
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr });

  const token = program.command('token').description('Manage client tokens.');

  token
    .command('create')
    .description('Create a token. Its value is printed once and never stored.')
    .requiredOption('--name <name>', 'a name to recognise the token, such as "laptop"')
    .addOption(
      new Option('--scope <scope>', '"read", or "deploy" (includes read)')
        .choices(SCOPES)
        .makeOptionMandatory(),
    )
    .action((options: { name: string; scope: Scope }) => {
      const tokens = new TokenService(openStore(), clock);
      const input = { name: options.name, scope: options.scope };
      const name = TokenNameSchema.safeParse(options.name, { reportInput: false });
      if (!name.success) {
        record('token.create', options.name, 'failed', input);
        throw new CliFailure(`Invalid name: ${z.prettifyError(name.error)}`);
      }
      try {
        const { token: value } = tokens.create(name.data, options.scope);
        record('token.create', name.data, 'succeeded', input);
        io.stdout(`${value}\n`);
        io.stderr(
          `Created token "${name.data}" with scope ${options.scope}. Store it now: it will not be shown again.\n`,
        );
      } catch (error) {
        if (!(error instanceof TokenNameTakenError)) throw error;
        record('token.create', name.data, 'failed', input);
        throw new CliFailure(`${error.message} Revoke it first or choose another name.`);
      }
    });

  token
    .command('list')
    .description('List tokens. Values are never shown.')
    .action(() => {
      io.stdout(formatTokens(new TokenService(openStore(), clock).list()));
    });

  token
    .command('revoke')
    .description('Revoke the active token with this name.')
    .argument('<name>', 'name of the token')
    .action((name: string) => {
      const revoked = new TokenService(openStore(), clock).revoke(name);
      record('token.revoke', name, revoked ? 'succeeded' : 'failed', { name });
      if (!revoked) throw new CliFailure(`There is no active token named "${name}".`);
      io.stderr(`Revoked token "${name}".\n`);
    });

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof CliFailure || error instanceof ConfigError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    throw error;
  } finally {
    store?.close();
  }
}

function formatTokens(tokens: readonly TokenRecord[]): string {
  if (tokens.length === 0) return 'No tokens.\n';
  const rows = [
    ['NAME', 'SCOPE', 'CREATED', 'LAST USED', 'STATUS'],
    ...tokens.map((t) => [
      t.name,
      t.scope,
      t.createdAt,
      t.lastUsedAt ?? '-',
      t.revokedAt === null ? 'active' : `revoked ${t.revokedAt}`,
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
    .concat('\n');
}
