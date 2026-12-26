import { Api } from './api.js';
import { ClientError } from './errors.js';
import { isHealthy, type Endpoint } from './http.js';
import { loadProfile, readToken, type Profile } from './profile.js';
import { TimeLimit, type Timer } from './timer.js';
import { OPEN_TIMEOUT_MS, SshTunnel } from './tunnel.js';

export interface ConnectionOptions {
  /** Folder with the profiles and tokens. */
  configDir: string;
  /** The profile to use, or the default one. */
  profile?: string | undefined;
  timer: Timer;
  env: NodeJS.ProcessEnv;
  /** The `ssh` program. */
  sshCommand?: string | undefined;
}

/**
 * The way to the server of one profile. A tunnel is shared by all calls. The profile and the token are read for each
 * call, so a corrected file works at once.
 */
export class ServerConnection {
  readonly #options: ConnectionOptions;
  /** By target: a profile that was changed gets another tunnel, and calls on the old one can end. */
  readonly #tunnels = new Map<string, SshTunnel>();
  readonly #stopping = new AbortController();

  constructor(options: ConnectionOptions) {
    this.#options = options;
  }

  /**
   * The API with the token of the profile. A token that is not protected is refused before anything is opened, and
   * through a tunnel the token is only sent after the API has answered without it.
   */
  async api(): Promise<Api> {
    const profile = await this.profile();
    const token = await readToken(profile);
    return new Api(await this.#endpoint(profile), token, this.#options.timer);
  }

  profile(): Promise<Profile> {
    return loadProfile(this.#options.configDir, this.#options.profile);
  }

  /** Checks, without a token, that the API of the profile answers. */
  async check(profile: Profile): Promise<void> {
    const endpoint = await this.#endpoint(profile);
    // The endpoint of a tunnel has just answered.
    if (profile.target.kind === 'ssh') return;
    const limit = new TimeLimit(this.#options.timer, OPEN_TIMEOUT_MS);
    try {
      const signal = AbortSignal.any([this.#stopping.signal, limit.signal]);
      if (await isHealthy(endpoint, signal)) return;
    } catch {
      // The error of the connection quotes the address. The profile has it.
    } finally {
      limit.end();
    }
    throw new ClientError(
      'unreachable',
      'The API does not answer at the "url" of the profile.',
      "Check the address and the port, that the server is on and that It's Hosted is running.",
    );
  }

  /** Ends the tunnels, with the requests in them, and waits until they are gone. */
  async close(): Promise<void> {
    this.#stopping.abort();
    await Promise.all([...this.#tunnels.values()].map((tunnel) => tunnel.close()));
  }

  async #endpoint({ target }: Profile): Promise<Endpoint> {
    const signal = this.#stopping.signal;
    if (signal.aborted) throw new ClientError('stopped', 'The client is stopping.');
    if (target.kind === 'direct') return { url: target.url };
    const key = JSON.stringify(target);
    let tunnel = this.#tunnels.get(key);
    if (tunnel === undefined) {
      const { sshCommand, env, timer } = this.#options;
      tunnel = new SshTunnel(target, { command: sshCommand ?? 'ssh', env, timer });
      this.#tunnels.set(key, tunnel);
    }
    await tunnel.ready(signal);
    return tunnel.endpoint;
  }
}
