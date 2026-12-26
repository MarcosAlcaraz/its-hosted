import { SCOPES, type Scope } from '@its-hosted/contracts';
import { Command, CommanderError, Option } from 'commander';
import { systemClock, type Clock } from './clock.js';
import { ConfigError, loadConfig } from './config.js';
import { openDataStore } from './start.js';
import type { AuditOutcome } from './store/audit.js';
import type { Store } from './store/store.js';
import type { TokenRecord } from './store/tokens.js';
import { TOKEN_NAME_RULE, TokenNameSchema, TokenNameTakenError, TokenService } from './tokens.js';

export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  clock?: Clock;
}

/** Recorded and shown instead of a name that is not valid, which could be a token value. */
const INVALID_NAME = '(invalid name)';

function parseName(value: string): string | undefined {
  const parsed = TokenNameSchema.safeParse(value, { reportInput: false });
  return parsed.success ? parsed.data : undefined;
}

/** Commander errors whose message only names what this CLI declares. */
const SAFE_USAGE_ERRORS = new Set([
  'commander.missingArgument',
  'commander.missingMandatoryOptionValue',
  'commander.optionMissingArgument',
]);

/** Never repeats an argument: it may be a token value pasted by mistake. */
function usageMessage(error: CommanderError): string {
  if (error.code.startsWith('commander.help')) return '';
  const reason = SAFE_USAGE_ERRORS.has(error.code)
    ? error.message
    : 'error: invalid command, option or value';
  return `${reason}\nAdd --help to see the usage.\n`;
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
    // Commander's own errors quote the arguments; `usageMessage` replaces them.
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr, outputError: () => {} });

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
      const store = openStore();
      const tokens = new TokenService(store, clock);
      const name = parseName(options.name);
      if (name === undefined) {
        record('token.create', INVALID_NAME, 'failed', {
          name: INVALID_NAME,
          scope: options.scope,
        });
        throw new CliFailure(`Invalid name: ${TOKEN_NAME_RULE}.`);
      }
      const input = { name, scope: options.scope };
      let value: string;
      try {
        // The token and its audit record commit together: no token exists without its record.
        value = store.transaction(() => {
          const created = tokens.create(name, options.scope);
          record('token.create', name, 'succeeded', input);
          return created.token;
        });
      } catch (error) {
        if (!(error instanceof TokenNameTakenError)) throw error;
        record('token.create', name, 'failed', input);
        throw new CliFailure(`${error.message} Revoke it first or choose another name.`);
      }
      io.stdout(`${value}\n`);
      io.stderr(
        `Created token "${name}" with scope ${options.scope}. Store it now: it will not be shown again.\n`,
      );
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
    .action((argument: string) => {
      const store = openStore();
      const name = parseName(argument);
      if (name === undefined) {
        // Never echo or record the argument: it may be a token value pasted by mistake.
        record('token.revoke', INVALID_NAME, 'failed', { name: INVALID_NAME });
        throw new CliFailure(`Invalid name: ${TOKEN_NAME_RULE}.`);
      }
      const tokens = new TokenService(store, clock);
      const revoked = store.transaction(() => {
        const changed = tokens.revoke(name);
        if (changed) record('token.revoke', name, 'succeeded', { name });
        return changed;
      });
      if (!revoked) {
        record('token.revoke', name, 'failed', { name });
        throw new CliFailure(`There is no active token named "${name}".`);
      }
      io.stderr(`Revoked token "${name}".\n`);
    });

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode !== 0) io.stderr(usageMessage(error));
      return error.exitCode;
    }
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
