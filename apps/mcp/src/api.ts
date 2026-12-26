import type { ClientRequest } from 'node:http';
import {
  AppLogsSchema,
  AppStatusSchema,
  AppSummarySchema,
  ErrorBodySchema,
  OperationAcceptedSchema,
  OperationSchema,
  sanitize,
  ServerStatusSchema,
  SOURCE_MEDIA_TYPE,
  SourceUploadedSchema,
  type AppLogs,
  type AppStatus,
  type AppSummary,
  type Operation,
  type ServerStatus,
  type Source,
} from '@its-hosted/contracts';
import { PackError, writeArchive, type ArchiveResult, type Selection } from '@its-hosted/packer';
import { z } from 'zod';
import { ClientError } from './errors.js';
import { openRequest, type Answer, type Endpoint, type OpenRequest } from './http.js';
import { TimeLimit, type Timer } from './timer.js';

/** How long the server may take to answer. Every route answers at once, also those that start long work. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** How long an upload may make no progress at all. */
export const UPLOAD_IDLE_MS = 120_000;

const AppsSchema = z.object({ apps: z.array(AppSummarySchema) });
const AppSchema = z.object({ app: AppStatusSchema });
const LogsSchema = z.object({ logs: AppLogsSchema });
const OperationBodySchema = z.object({ operation: OperationSchema });

/** The HTTP API of the server, with the token of one profile. The token goes nowhere but the `Authorization` header. */
export class Api {
  readonly #endpoint: Endpoint;
  readonly #token: string;
  readonly #timer: Timer;

  constructor(endpoint: Endpoint, token: string, timer: Timer) {
    this.#endpoint = endpoint;
    this.#token = token;
    this.#timer = timer;
  }

  server(signal?: AbortSignal): Promise<ServerStatus> {
    return this.#get('/v1/server', ServerStatusSchema, signal);
  }

  async apps(signal?: AbortSignal): Promise<AppSummary[]> {
    return (await this.#get('/v1/apps', AppsSchema, signal)).apps;
  }

  async app(name: string, signal?: AbortSignal): Promise<AppStatus> {
    return (await this.#get(`/v1/apps/${encodeURIComponent(name)}`, AppSchema, signal)).app;
  }

  async logs(
    name: string,
    query: { lines: number; service?: string | undefined },
    signal?: AbortSignal,
  ): Promise<AppLogs> {
    const search = new URLSearchParams({ lines: String(query.lines) });
    if (query.service !== undefined) search.set('service', query.service);
    const path = `/v1/apps/${encodeURIComponent(name)}/logs?${search}`;
    return (await this.#get(path, LogsSchema, signal)).logs;
  }

  async operation(id: string, signal?: AbortSignal): Promise<Operation> {
    const path = `/v1/operations/${encodeURIComponent(id)}`;
    return (await this.#get(path, OperationBodySchema, signal)).operation;
  }

  /** Starts a deploy, rollback, stop or start. The operation goes on in the server. */
  async change(
    name: string,
    action: 'deploy' | 'rollback' | 'stop' | 'start',
    body?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<Operation> {
    const answer = await this.#send(
      'POST',
      `/v1/apps/${encodeURIComponent(name)}/${action}`,
      body,
      signal,
    );
    try {
      refuseErrors(answer, true);
      return parse(answer, OperationAcceptedSchema).operation;
    } catch (error) {
      if (!(error instanceof ClientError) || error.code !== 'bad_answer') throw error;
      // Something in between can also answer in place of the server, after that has accepted the request.
      throw uncertain(
        `The request was sent, but this client does not understand the answer (HTTP ${answer.status}).`,
      );
    }
  }

  /**
   * Packs the selected files straight into the request, so nothing is left on the disk. An upload changes no app: the
   * server drops one that was cut short, and one that nobody deploys within a day.
   */
  async upload(selection: Selection, signal: AbortSignal): Promise<Source> {
    const { request, answered } = this.#open('POST', '/v1/sources', signal, {
      'content-type': SOURCE_MEDIA_TYPE,
    });
    const watching = new AbortController();
    void this.#endWhenIdle(request, watching.signal);
    const packed = writeArchive(selection, request);
    // The server may refuse the upload before its end. Then its answer says why, and packing fails only because the
    // connection closes. Problems of the files themselves are the packer's to tell.
    const unpackable = new Promise<never>((_, reject) => {
      packed.catch((error: unknown) => {
        if (error instanceof PackError) reject(error);
      });
    });
    let answer: Answer;
    let archive: ArchiveResult;
    try {
      answer = await Promise.race([answered, unpackable]);
      refuseErrors(answer);
      archive = await packed;
    } catch (error) {
      if (error instanceof ClientError || error instanceof PackError) throw error;
      if (signal.aborted) throw new ClientError('stopped', 'The upload was cancelled.');
      throw new ClientError(
        'unreachable',
        'The connection to the server was lost during the upload. Nothing was deployed.',
        'Try again.',
      );
    } finally {
      watching.abort();
      request.destroy();
    }
    const { source } = parse(answer, SourceUploadedSchema);
    if (source.digest !== archive.digest) {
      throw new ClientError(
        'bad_answer',
        'The server received something else than what was sent. Nothing was deployed.',
        'Try again.',
      );
    }
    return source;
  }

  /** Ends an upload whose connection takes nothing more, or whose answer does not come. */
  async #endWhenIdle(request: ClientRequest, watching: AbortSignal): Promise<void> {
    let progress = 0;
    request.on('drain', () => (progress += 1));
    try {
      for (let seen = -1; seen !== progress;) {
        seen = progress;
        await this.#timer.sleep(UPLOAD_IDLE_MS, watching);
      }
      request.destroy();
    } catch {
      // The upload has ended.
    }
  }

  async #get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const answer = await this.#send('GET', path, undefined, signal);
    refuseErrors(answer);
    return parse(answer, schema);
  }

  #open(
    method: 'GET' | 'POST',
    path: string,
    signal: AbortSignal,
    headers: Record<string, string> = {},
  ): OpenRequest {
    return openRequest(this.#endpoint, {
      method,
      path,
      signal,
      headers: { ...headers, authorization: `Bearer ${this.#token}` },
    });
  }

  async #send(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    signal?: AbortSignal,
  ): Promise<Answer> {
    const limit = new TimeLimit(this.#timer, REQUEST_TIMEOUT_MS);
    const { request, answered, mayHaveArrived } = this.#open(
      method,
      path,
      signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal]),
      body === undefined ? {} : { 'content-type': 'application/json' },
    );
    let answer: Answer;
    try {
      request.end(body === undefined ? undefined : JSON.stringify(body));
      answer = await answered;
    } catch (error) {
      if (method === 'POST' && mayHaveArrived()) {
        throw uncertain('The request was sent, but its answer did not arrive.');
      }
      if (error instanceof ClientError) throw error;
      if (signal?.aborted === true) throw new ClientError('stopped', 'The call was cancelled.');
      throw new ClientError(
        'unreachable',
        limit.signal.aborted
          ? 'The server did not answer in time.'
          : 'The connection to the server failed.',
        'Run "its-hosted doctor" to check the connection.',
      );
    } finally {
      limit.end();
    }
    return answer;
  }
}

/** A change that the server may have accepted. It is never sent again. */
function uncertain(what: string): ClientError {
  return new ClientError(
    'answer_lost',
    `${what} The server may have accepted it.`,
    'Before you try again, use app_status with the name of the app to see whether it changed or an operation is running.',
  );
}

/** With `isChange`, an internal error is no refusal: it says nothing about what was done before it. */
function refuseErrors({ status, body }: Answer, isChange = false): void {
  if (status >= 200 && status < 300) return;
  const parsed = ErrorBodySchema.safeParse(parseJson(body));
  if (!parsed.success) throw unknownAnswer(status);
  const { code, message, hint } = parsed.data.error;
  if (isChange && code === 'internal') throw unknownAnswer(status);
  if (code === 'unauthorized') {
    throw new ClientError(
      'refused',
      'The server does not accept the token of this profile. It may have been revoked.',
      'Create another token on the server and store it in the token file of the profile.',
    );
  }
  throw new ClientError('refused', `${sanitize(message)} [${code}]`, hint && sanitize(hint));
}

function parse<T>({ status, body }: Answer, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(parseJson(body));
  if (!parsed.success) throw unknownAnswer(status);
  return parsed.data;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function unknownAnswer(status: number): ClientError {
  return new ClientError(
    'bad_answer',
    `The server gave an answer that this client does not understand (HTTP ${status}).`,
    'Check that the client and the server have the same version.',
  );
}
