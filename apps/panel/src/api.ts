import type {
  AuditPage,
  CreatedToken,
  CreateToken,
  ErrorCode,
  OwnerSession,
  ServerStatus,
  TokenList,
} from '@its-hosted/contracts';

/** A request that did not succeed. The page shows a text of its own for the code, never one of the answer. */
export class ApiFailure extends Error {
  override readonly name = 'ApiFailure';

  constructor(
    /** `unreachable`: no answer, or one that is not from the server, such as an error of the gateway. */
    readonly code: ErrorCode | 'unreachable',
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

/** Only paths of the panel's own server, so the session never goes to another origin. */
type Path = `/panel/v1/${string}`;

async function send<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: Path,
  options: { session?: string; body?: object } = {},
): Promise<T> {
  const { session, body } = options;
  let answer: Response;
  let content: unknown;
  try {
    answer = await fetch(path, {
      method,
      headers: {
        ...(session === undefined ? {} : { authorization: `Bearer ${session}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    content = answer.status === 204 ? undefined : await answer.json();
  } catch {
    throw new ApiFailure('unreachable');
  }
  if (answer.ok) return content as T;
  const error = (content as { error?: { code?: ErrorCode; retryAfterSeconds?: number } } | null)
    ?.error;
  throw new ApiFailure(error?.code ?? 'unreachable', error?.retryAfterSeconds);
}

export const signIn = (password: string): Promise<OwnerSession> =>
  send('POST', '/panel/v1/session', { body: { password } });

export const setUpOwner = (code: string, password: string): Promise<OwnerSession> =>
  send('POST', '/panel/v1/owner', { body: { code, password } });

/** The routes that need a session. */
export interface OwnerApi {
  signOut(): Promise<void>;
  server(): Promise<ServerStatus>;
  tokens(): Promise<TokenList>;
  createToken(token: CreateToken): Promise<CreatedToken>;
  revokeToken(id: number): Promise<void>;
  /** A page of the audit log: the records older than `before`, or the newest. */
  audit(before: number | null): Promise<AuditPage>;
}

/** `onEnded` is called when the server does not accept the session any more. */
export function ownerApi(session: string, onEnded: () => void): OwnerApi {
  const call = <T>(method: 'GET' | 'POST' | 'DELETE', path: Path, body?: object): Promise<T> =>
    send<T>(method, path, { session, ...(body === undefined ? {} : { body }) }).catch(
      (error: unknown) => {
        if (error instanceof ApiFailure && error.code === 'unauthorized') onEnded();
        throw error;
      },
    );
  return {
    signOut: () => call('DELETE', '/panel/v1/session'),
    server: () => call('GET', '/panel/v1/server'),
    tokens: () => call('GET', '/panel/v1/tokens'),
    createToken: (token) => call('POST', '/panel/v1/tokens', token),
    revokeToken: (id) => call('DELETE', `/panel/v1/tokens/${id}`),
    audit: (before) =>
      call('GET', before === null ? '/panel/v1/audit' : `/panel/v1/audit?before=${before}`),
  };
}
