import { BlockList, isIP } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { describeIssue, REDACTED, replaceTokenValues } from '@its-hosted/contracts';
import type { BoundFolder, FileIdentity } from '@its-hosted/packer';
import { z } from 'zod';
import { openConfigFolder, UnsafeFolderError } from './config-folder.js';
import { ClientError } from './errors.js';

/** Connection profiles, inside the configuration folder. The token of a profile is next to it, in `<name>.token`. */
export const PROFILES_FILE = 'profiles.json';
export const DEFAULT_API_PORT = 8470;
const MAX_PROFILES_BYTES = 256 * 1024;
const MAX_TOKEN_BYTES = 1024;

const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROFILE_NAME_RULE =
  'expected 1 to 63 lowercase letters, digits or "-", starting with a letter or digit';

const PortSchema = z.number().int().min(1).max(65535);

/** Each value becomes an argument of `ssh`, so none can start with "-" or hold what `ssh` would expand. */
const SshSchema = z.strictObject({
  host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/, {
    error: 'expected a host name, an address or a Host of your SSH configuration',
  }),
  user: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/, { error: 'expected a user name' })
    .optional(),
  port: PortSchema.optional(),
  identityFile: z
    .string()
    .max(1024)
    .regex(/^(?:~\/|\/)[^%$\p{C}]+$/u, {
      error: 'expected a path that starts with "/" or "~/", without "%" or "$"',
    })
    .optional(),
});
export type SshSettings = z.infer<typeof SshSchema>;

const PRIVATE_NETWORKS = new BlockList();
PRIVATE_NETWORKS.addSubnet('127.0.0.0', 8);
PRIVATE_NETWORKS.addSubnet('10.0.0.0', 8);
PRIVATE_NETWORKS.addSubnet('172.16.0.0', 12);
PRIVATE_NETWORKS.addSubnet('192.168.0.0', 16);
// Tailscale and other carrier-grade NAT addresses.
PRIVATE_NETWORKS.addSubnet('100.64.0.0', 10);
PRIVATE_NETWORKS.addAddress('::1', 'ipv6');
PRIVATE_NETWORKS.addSubnet('fc00::', 7, 'ipv6');

/**
 * Whether a token may be sent to this address. Without TLS, only to the numeric address of a private network: a name
 * could lead anywhere by the time it is looked up.
 */
function isAllowedUrl(value: string): boolean {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || url.username !== '' || url.password !== '') return false;
  if (url.pathname !== '/' || /[?#]/.test(value)) return false;
  if (url.protocol === 'https:') return true;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  return (
    url.protocol === 'http:' &&
    family !== 0 &&
    PRIVATE_NETWORKS.check(host, family === 6 ? 'ipv6' : 'ipv4')
  );
}

const SettingsSchema = z
  .strictObject({
    /** Reach the API through an SSH tunnel. */
    ssh: SshSchema.optional(),
    /** Port of the API on the server's 127.0.0.1. Only with `ssh`. */
    apiPort: PortSchema.optional(),
    /** Reach the API directly, over a private network or HTTPS. */
    url: z
      .string()
      .max(2048)
      .refine(isAllowedUrl, {
        error:
          'expected "http://<address>:<port>" with the IP address of a private network, or an "https://" address, without a path or credentials',
      })
      .optional(),
  })
  .superRefine((settings, context) => {
    if ((settings.ssh === undefined) === (settings.url === undefined)) {
      context.addIssue({ code: 'custom', path: ['ssh'], message: 'set either "ssh" or "url"' });
    }
    if (settings.url !== undefined && settings.apiPort !== undefined) {
      context.addIssue({ code: 'custom', path: ['apiPort'], message: 'is only used with "ssh"' });
    }
  });

const ProfilesSchema = z.strictObject({
  /** The profile to use when none is named. Not needed when there is only one. */
  default: z.string().regex(PROFILE_NAME, { error: PROFILE_NAME_RULE }).optional(),
  profiles: z.record(z.string(), z.unknown()),
});

export type Target =
  { kind: 'ssh'; ssh: SshSettings; apiPort: number } | { kind: 'direct'; url: string };

export interface Profile {
  name: string;
  target: Target;
  tokenFile: string;
  /** The folder the profile was read from. Its token is only read from the same one. */
  folder: FileIdentity;
}

/** `$XDG_CONFIG_HOME/its-hosted`, or `~/.config/its-hosted`. */
export function configDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const base = env['XDG_CONFIG_HOME'];
  return join(base !== undefined && isAbsolute(base) ? base : join(home, '.config'), 'its-hosted');
}

export function isProfileName(name: string): boolean {
  return PROFILE_NAME.test(name);
}

/** Reads the profile `name`, or the default one. */
export async function loadProfile(dir: string, name?: string): Promise<Profile> {
  if (name !== undefined && !isProfileName(name)) {
    throw new ClientError('profile', `The name of the profile is not valid: ${PROFILE_NAME_RULE}.`);
  }
  const path = join(dir, PROFILES_FILE);
  const invalid = (details: string): ClientError =>
    new ClientError('profile', `${PROFILES_FILE} is not valid. ${details}`, `Edit ${path}`);
  const { text, folder } = await readOwnFile(dir, PROFILES_FILE, {
    code: 'profile',
    label: `The file ${PROFILES_FILE}`,
    // Whoever can change it could have the token sent to another server.
    refusedMode: 0o022,
    refusal: 'can be changed by other users',
    fix: `chmod 644 ${shellQuote(path)}`,
    maxBytes: MAX_PROFILES_BYTES,
    missing: `There is no connection profile yet. Create ${path} as the setup guide shows.`,
  });
  let value: unknown;
  let isReserved = false;
  try {
    value = JSON.parse(text, (key, inner: unknown) => {
      if (key === '__proto__') isReserved = true;
      return inner;
    });
  } catch {
    // The error of the parser quotes the text around the mistake.
    throw invalid('It is not JSON.');
  }
  // Zod leaves such a key out of a record without a word. The profiles would then look fewer than they are.
  if (isReserved) throw invalid('It has the name "__proto__", which is reserved.');
  const parsed = ProfilesSchema.safeParse(value, { reportInput: false });
  if (!parsed.success) throw invalid(describeIssues(ProfilesSchema, parsed.error));
  const names = Object.keys(parsed.data.profiles);
  if (!names.every(isProfileName)) {
    throw invalid(`A profile has a name that cannot be used: ${PROFILE_NAME_RULE}.`);
  }
  const chosen = name ?? parsed.data.default ?? (names.length === 1 ? names[0] : undefined);
  if (chosen === undefined) {
    throw invalid(
      names.length === 0
        ? 'It has no profiles.'
        : 'It has several profiles. Name one with --profile, or set "default".',
    );
  }
  if (!Object.hasOwn(parsed.data.profiles, chosen)) {
    throw invalid(`It has no profile named "${chosen}".`);
  }
  const settings = SettingsSchema.safeParse(parsed.data.profiles[chosen], { reportInput: false });
  if (!settings.success) {
    throw invalid(`Profile "${chosen}": ${describeIssues(SettingsSchema, settings.error)}`);
  }
  const { ssh, url, apiPort } = settings.data;
  return {
    name: chosen,
    target:
      ssh === undefined
        ? { kind: 'direct', url: new URL(url as string).origin }
        : { kind: 'ssh', ssh, apiPort: apiPort ?? DEFAULT_API_PORT },
    tokenFile: join(dir, tokenName(chosen)),
    folder,
  };
}

function tokenName(profile: string): string {
  return `${profile}.token`;
}

function describeIssues(schema: z.ZodType, error: z.ZodError): string {
  return `${error.issues.map((issue) => describeIssue(schema, issue)).join('; ')}.`;
}

/** The token of a profile. It is only ever sent to the API of that profile, and never shown. */
export async function readToken(profile: Profile): Promise<string> {
  const path = profile.tokenFile;
  const { text, folder } = await readOwnFile(dirname(path), tokenName(profile.name), {
    code: 'token_file',
    label: `The token file of profile "${profile.name}"`,
    refusedMode: 0o177,
    refusal: 'must be open to nobody but you',
    fix: `chmod 600 ${shellQuote(path)}`,
    maxBytes: MAX_TOKEN_BYTES,
    missing: `Create a token on the server and store it in ${path} with mode 0600, as the setup guide shows.`,
  });
  if (folder.dev !== profile.folder.dev || folder.ino !== profile.folder.ino) {
    // Its token may be for another server than the one of the profile.
    throw new ClientError('token_file', 'The configuration folder was replaced.', 'Try again.');
  }
  const token = text.trim();
  if (replaceTokenValues(token) !== REDACTED) {
    throw new ClientError(
      'token_file',
      `The token file of profile "${profile.name}" does not hold a token.`,
      'It must hold only the value that "token create" printed on the server. It starts with "ih_".',
    );
  }
  return token;
}

interface OwnFile {
  code: 'profile' | 'token_file';
  label: string;
  /** Permission bits that the file must not have. */
  refusedMode: number;
  refusal: string;
  /** The command that removes those permissions. */
  fix: string;
  maxBytes: number;
  missing: string;
}

/**
 * Reads a small file of this user in the configuration folder. The folder is checked first and the file is opened from
 * it, so it is not the one of a folder that takes its place. The owner and the permissions are those of the open file,
 * so what is read is what was checked. Links are refused: they could lead to a file that others can replace.
 */
async function readOwnFile(
  dir: string,
  name: string,
  file: OwnFile,
): Promise<{ text: string; folder: FileIdentity }> {
  const path = join(dir, name);
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new ClientError(
      file.code,
      'File permissions cannot be checked on this system, so the token cannot be protected.',
      'Use Linux, macOS or WSL.',
    );
  }
  const fail = (problem: string, hint: string): ClientError =>
    new ClientError(file.code, `${file.label} ${problem}.`, hint);
  let folder: BoundFolder | undefined;
  try {
    folder = await openConfigFolder(dir, uid);
    // A pipe does not block: it is refused below like anything that is not a regular file.
    const handle = await folder.open(name);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw fail('is not a regular file', file.missing);
      if (stats.uid !== uid) throw fail('belongs to another user', `Check who wrote ${path}`);
      if ((stats.mode & file.refusedMode) !== 0) {
        const mode = (stats.mode & 0o777).toString(8).padStart(4, '0');
        throw fail(`${file.refusal}, and its mode is ${mode}`, `Run: ${file.fix}`);
      }
      const buffer = Buffer.alloc(file.maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > file.maxBytes) throw fail('is too large', `Check ${path}`);
      return { text: buffer.toString('utf8', 0, length), folder: folder.identity };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ClientError) throw error;
    if (error instanceof UnsafeFolderError) throw unsafeFolder(file, error);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw fail('does not exist', file.missing);
    if (code === 'ELOOP') {
      throw fail('is a link, and links are not followed', `Put the file itself at ${path}`);
    }
    throw fail('could not be read', `Check that you may read ${path}`);
  } finally {
    await folder?.close();
  }
}

function unsafeFolder(file: OwnFile, { problem, path }: UnsafeFolderError): ClientError {
  const refused = (reason: string, hint: string): ClientError =>
    new ClientError(file.code, `${file.label} was not read: ${reason}.`, hint);
  switch (problem) {
    case 'writable':
      return refused(
        'other users can write to its folder or to one above it, and could replace it',
        `Run: chmod go-w ${shellQuote(path)}`,
      );
    case 'owner':
      return refused(
        'its folder, or one above it, belongs to another user, who could replace it',
        `Check who owns ${path}`,
      );
    case 'links':
      return refused('there are too many links on the way to its folder', `Check ${path}`);
  }
}

/** A path as one word of a shell command. */
function shellQuote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}
