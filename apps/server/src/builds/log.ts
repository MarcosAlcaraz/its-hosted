import { FAILURE_LINES, type BuildFailure } from '@its-hosted/contracts';
import { replaceTokenValues, TokenRedactor } from '../redact.js';
import type { StoredLog } from '../store/builds.js';

/** Default size of a stored build log. */
export const MAX_LOG_BYTES = 1024 * 1024;
/** Part of the limit that keeps the start of the log; the rest keeps the end. */
const HEAD_SHARE = 0.25;
/** Longest line, in characters, in a failure summary. The full line stays in the log. */
const MAX_SUMMARY_LINE = 1000;
const MAX_STEP = 512;

// Terminal escapes, other control characters and bidirectional overrides. The log is shown to
// people and agents: it must not move a cursor or reorder the text it is shown in.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The text without escapes and control characters, with `\n` as the only line break, and without
 * client token values, also those that removing a control character joined together.
 */
export function sanitize(text: string): string {
  return replaceTokenValues(
    text.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(CONTROLS, ''),
  );
}

/**
 * Collects a build's output in bounded memory: the first quarter of the limit and the most recent
 * rest. What falls between them is only counted. Client token values are replaced as the output
 * comes, before anything is kept, also when a token is split between chunks.
 */
export class BoundedLog {
  readonly #headLimit: number;
  readonly #tailLimit: number;
  readonly #redactor = new TokenRedactor();
  #head: Buffer[] = [];
  #headBytes = 0;
  #tail: Buffer[] = [];
  #tailBytes = 0;
  #totalBytes = 0;

  constructor(maxBytes = MAX_LOG_BYTES) {
    this.#headLimit = Math.floor(maxBytes * HEAD_SHARE);
    this.#tailLimit = maxBytes - this.#headLimit;
  }

  append(chunk: Buffer): void {
    this.#keep(this.#redactor.write(chunk));
  }

  /** Adds what was held back to tell whether it was a token. Call it once the output has ended. */
  end(): void {
    this.#keep(this.#redactor.end());
  }

  #keep(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#totalBytes += chunk.length;
    let rest = chunk;
    if (this.#headBytes < this.#headLimit) {
      const taken = rest.subarray(0, this.#headLimit - this.#headBytes);
      this.#head.push(taken);
      this.#headBytes += taken.length;
      rest = rest.subarray(taken.length);
    }
    if (rest.length === 0) return;
    this.#tail.push(rest);
    this.#tailBytes += rest.length;
    while (this.#tailBytes > this.#tailLimit) {
      const first = this.#tail[0] as Buffer;
      const excess = this.#tailBytes - this.#tailLimit;
      if (first.length <= excess) {
        this.#tail.shift();
        this.#tailBytes -= first.length;
      } else {
        this.#tail[0] = first.subarray(excess);
        this.#tailBytes -= excess;
      }
    }
  }

  /**
   * The log as stored: start, a marker line if something was left out, and end. Until `end`, the
   * last few bytes are left out if they could be the start of a token.
   */
  snapshot(): StoredLog {
    let head = Buffer.concat(this.#head);
    let tail = Buffer.concat(this.#tail);
    if (this.#totalBytes === head.length + tail.length) {
      return { text: sanitize(Buffer.concat([head, tail]).toString()), omittedBytes: 0 };
    }
    // Whole lines only on both sides, so the marker stands on its own line.
    const lastNewline = head.lastIndexOf(0x0a);
    if (lastNewline >= 0) head = head.subarray(0, lastNewline + 1);
    // When no whole line with text fits, as with one very long last line, the end of that line is
    // kept instead: the tail is already bounded.
    const firstNewline = tail.indexOf(0x0a);
    if (firstNewline >= 0) {
      const lines = tail.subarray(firstNewline + 1);
      if (lines.toString().trim() !== '') tail = lines;
    }
    const omittedBytes = this.#totalBytes - head.length - tail.length;
    const start = sanitize(head.toString());
    const marker = `[its-hosted: ${omittedBytes} bytes of output left out]`;
    return {
      text: `${start}${start.endsWith('\n') ? '' : '\n'}${marker}\n${sanitize(tail.toString())}`,
      omittedBytes,
    };
  }
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** `#8 [build 3/5] RUN pnpm build`: the line that opens a step in BuildKit's plain output. */
const STEP_HEADER = /^#(\d+) (\[[^\]\n]*\] .*)$/;
/** `#8 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 2` */
const STEP_ERROR = /^#(\d+) ERROR: /;
/** ` > [build 3/5] RUN pnpm build:` in the summary BuildKit prints after a failure. */
const FAILED_STEP = /^ *> (\[[^\]\n]*\] .*?):?$/;

/** The failing step, from the plain progress output of `docker buildx build`. */
export function failingStep(lines: readonly string[]): string | null {
  const headers = new Map<string, string>();
  let failedId: string | undefined;
  let quoted: string | undefined;
  for (const line of lines) {
    const header = STEP_HEADER.exec(line);
    if (header !== null && !headers.has(header[1] as string)) {
      headers.set(header[1] as string, header[2] as string);
    }
    const error = STEP_ERROR.exec(line);
    if (error !== null) failedId = error[1];
    const failed = FAILED_STEP.exec(line);
    if (failed !== null) quoted = failed[1];
  }
  const step = (failedId === undefined ? undefined : headers.get(failedId)) ?? quoted;
  return step === undefined ? null : shorten(step, MAX_STEP);
}

/** What an agent needs to fix a failed build: the service, the step and the last lines. */
export function summarizeFailure(service: string, log: string): BuildFailure {
  const lines = log.split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  return {
    service,
    step: failingStep(lines),
    lines: lines.slice(-FAILURE_LINES).map((line) => shorten(line, MAX_SUMMARY_LINE)),
    untrusted: true,
  };
}
