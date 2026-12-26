import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Argument, Command, CommanderError } from 'commander';
import { ServerConnection } from './connection.js';
import { diagnose, doctorText } from './doctor.js';
import { ClientError } from './errors.js';
import { versionLine } from './index.js';
import { configDir, isProfileName } from './profile.js';
import { ItsHostedMcp } from './server.js';
import { CLIENTS, setupSnippet, type ClientName } from './setup.js';
import { cleanText } from './text.js';
import { systemTimer, type Timer } from './timer.js';

export interface CliIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Home folders of the user. The first one has the configuration, and none can be deployed. */
  homes: readonly [string, ...string[]];
  version: string;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** Aborts when the process is asked to end. */
  signal: AbortSignal;
  timer?: Timer;
  /** The `ssh` program. For tests. */
  sshCommand?: string;
}

/** Commander errors whose message only names what this command declares. The others repeat the arguments. */
const SAFE_USAGE_ERRORS = new Set(['commander.missingArgument', 'commander.optionMissingArgument']);

function usageMessage(error: CommanderError): string {
  if (error.code.startsWith('commander.help')) return '';
  const reason = SAFE_USAGE_ERRORS.has(error.code)
    ? error.message
    : 'error: invalid command, option or value';
  return `${reason}\nAdd --help to see the usage.\n`;
}

const PROFILE_OPTION = [
  '--profile <name>',
  'the connection profile, instead of the default one',
] as const;

/** The `its-hosted` command. Returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const timer = io.timer ?? systemTimer;
  const config = configDir(io.env, io.homes[0]);
  const connect = (profile: string | undefined): ServerConnection =>
    new ServerConnection({
      configDir: config,
      profile,
      timer,
      env: io.env,
      sshCommand: io.sshCommand,
    });
  let exitCode = 0;

  const program = new Command('its-hosted')
    .description('Deploy apps to your own server from a coding agent.')
    .version(versionLine(io.version))
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout.write(text),
      writeErr: (text) => io.stderr.write(text),
      // Commander's own errors quote the arguments; `usageMessage` replaces them.
      outputError: () => {},
    });

  program
    .command('mcp')
    .description('Run the MCP server on standard input and output. Coding agents start it.')
    .option(...PROFILE_OPTION)
    .action(async ({ profile }: { profile?: string }) => {
      const connection = connect(profile);
      const mcp = new ItsHostedMcp({
        connection,
        timer,
        version: io.version,
        folders: { cwd: io.cwd, homes: io.homes, configDir: config },
      });
      const ended = untilEnded(io);
      try {
        await mcp.server.connect(new StdioServerTransport(io.stdin, io.stdout));
        await ended;
      } finally {
        // Together: an upload that waits for the tunnel ends when the tunnel does.
        await Promise.all([mcp.close(), connection.close()]);
      }
    });

  program
    .command('doctor')
    .description('Check the profile, the token file and the connection to the server.')
    .option(...PROFILE_OPTION)
    .action(async ({ profile }: { profile?: string }) => {
      const connection = connect(profile);
      const stop = (): void => void connection.close();
      io.signal.addEventListener('abort', stop, { once: true });
      try {
        const results = await diagnose(connection);
        io.stdout.write(cleanText(doctorText(results)));
        if (results.some(({ status }) => status !== 'ok')) exitCode = 1;
      } finally {
        io.signal.removeEventListener('abort', stop);
        await connection.close();
      }
    });

  program
    .command('setup')
    .description('Print the settings that connect a coding agent.')
    .addArgument(new Argument('<client>', 'the coding agent').choices(CLIENTS))
    .option(...PROFILE_OPTION)
    .action((client: ClientName, { profile }: { profile?: string }) => {
      if (profile !== undefined && !isProfileName(profile)) {
        throw new ClientError('profile', 'The name of the profile is not valid.');
      }
      const { file, text } = setupSnippet(client, profile);
      // Apart from the settings, so those can go straight to a file.
      io.stderr.write(`Add this to ${file}:\n\n`);
      io.stdout.write(text);
    });

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode !== 0) io.stderr.write(usageMessage(error));
      return error.exitCode;
    }
    if (error instanceof ClientError) {
      io.stderr.write(`${cleanText(error.message)}\n`);
      return 1;
    }
    throw error;
  }
}

/** Resolves when the client has closed either stream, or the process is asked to end. */
function untilEnded({ stdin, stdout, signal }: CliIo): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => resolve();
    if (signal.aborted) end();
    signal.addEventListener('abort', end, { once: true });
    stdin.once('end', end).once('close', end).once('error', end);
    // Writing to a client that is gone. The listener stays, so later writes do not end the process either.
    stdout.on('error', end);
  });
}
