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

/** Smallest stored log: room for the marker line and some output on each side of it. */
export const MIN_LOG_BYTES = 256;

function markerLine(omittedBytes: number): string {
  return `[its-hosted: ${omittedBytes} bytes of output left out]\n`;
}

const isContinuation = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

/** The last index at or before `index` where a UTF-8 character starts, or the end. */
function charBoundaryBefore(bytes: Buffer, index: number): number {
  let cut = Math.min(index, bytes.length);
  while (cut > 0 && isContinuation(bytes[cut])) cut -= 1;
  return cut;
}

/** The length of `bytes` without a last UTF-8 character that the end cut short. */
function completeLength(bytes: Buffer): number {
  let lead = bytes.length - 1;
  while (lead > 0 && bytes.length - lead < 4 && isContinuation(bytes[lead])) lead -= 1;
  const byte = bytes[lead];
  if (byte === undefined) return bytes.length;
  const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return lead + size > bytes.length ? lead : bytes.length;
}

/** The first index at or after `index` where a UTF-8 character starts. */
function charBoundaryAfter(bytes: Buffer, index: number): number {
  let cut = Math.max(index, 0);
  while (cut < bytes.length && isContinuation(bytes[cut])) cut += 1;
  return cut;
}

/** At most `budget` bytes of the start of `text`, cut after its last whole line if it has one. */
function keepStart(text: Buffer, budget: number): Buffer {
  const start = text.subarray(0, charBoundaryBefore(text, budget));
  const lastNewline = start.lastIndexOf(0x0a);
  return lastNewline >= 0 ? start.subarray(0, lastNewline + 1) : start;
}

/**
 * At most `budget` bytes of the end of `text`, from its first whole line. When no whole line with
 * text fits, as with one very long last line, the end of that line is kept instead.
 */
function keepEnd(text: Buffer, budget: number): Buffer {
  const end = text.subarray(charBoundaryAfter(text, text.length - budget));
  const firstNewline = end.indexOf(0x0a);
  if (firstNewline < 0) return end;
  const lines = end.subarray(firstNewline + 1);
  return lines.toString().trim() === '' ? end : lines;
}

/**
 * Collects a build's output in bounded memory: the first quarter of the limit and the most recent
 * rest. What falls between them is only counted. Client token values are replaced as the output
 * comes, before anything is kept, also when a token is split between chunks.
 */
export class BoundedLog {
  readonly #maxBytes: number;
  readonly #headLimit: number;
  readonly #tailLimit: number;
  readonly #redactor = new TokenRedactor();
  readonly #steps = new StepTracker();
  #head: Buffer[] = [];
  #headBytes = 0;
  #tail: Buffer[] = [];
  #tailBytes = 0;
  #totalBytes = 0;

  constructor(maxBytes = MAX_LOG_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes < MIN_LOG_BYTES) {
      throw new TypeError(`The log limit must be an integer of at least ${MIN_LOG_BYTES} bytes.`);
    }
    this.#maxBytes = maxBytes;
    this.#headLimit = Math.floor(maxBytes * HEAD_SHARE);
    this.#tailLimit = maxBytes - this.#headLimit;
  }

  append(chunk: Buffer): void {
    this.#keep(this.#redactor.write(chunk));
  }

  /** Adds what was held back to tell whether it was a token. Call it once the output has ended. */
  end(): void {
    this.#keep(this.#redactor.end());
    this.#steps.end();
  }

  /** The step that failed, from the whole output, or null when the builder reported none. */
  get failingStep(): string | null {
    return this.#steps.step;
  }

  #keep(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#steps.write(chunk);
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
   * The log as stored: start, a marker line if something was left out, and end. Its sanitized
   * UTF-8 text never has more bytes than the limit, marker included. Until `end`, the last few
   * bytes are left out if they could be the start of a token.
   *
   * `omittedBytes` counts the output bytes that were not kept, and the bytes of sanitized text
   * dropped to fit the limit, such as the replacement characters of malformed UTF-8.
   */
  snapshot(): StoredLog {
    const head = Buffer.concat(this.#head);
    const tail = Buffer.concat(this.#tail);
    const whole = this.#totalBytes === head.length + tail.length;
    if (whole) {
      const text = sanitize(Buffer.concat([head, tail]).toString());
      if (Buffer.byteLength(text) <= this.#maxBytes) return { text, omittedBytes: 0 };
    }
    // A character cut by the limits of the start or the end is left out whole.
    const rawStart = head.subarray(0, completeLength(head));
    const rawEnd = tail.subarray(charBoundaryAfter(tail, 0));
    const start = Buffer.from(sanitize(rawStart.toString()));
    const end = Buffer.from(sanitize(rawEnd.toString()));
    const rawOmitted = this.#totalBytes - rawStart.length - rawEnd.length;
    // Room for the marker, with as many digits as the largest count it can show, and a line break
    // before it.
    const reserve = 1 + Buffer.byteLength(markerLine(rawOmitted + start.length + end.length));
    const budget = this.#maxBytes - reserve;
    let headBudget = Math.min(start.length, Math.floor(budget * HEAD_SHARE));
    const tailBudget = Math.min(end.length, budget - headBudget);
    headBudget = Math.min(start.length, budget - tailBudget);
    const keptStart = keepStart(start, headBudget);
    const keptEnd = keepEnd(end, tailBudget);
    const omittedBytes = rawOmitted + start.length - keptStart.length + end.length - keptEnd.length;
    const first = keptStart.toString();
    const separator = first === '' || first.endsWith('\n') ? '' : '\n';
    return {
      text: `${first}${separator}${markerLine(omittedBytes)}${keptEnd.toString()}`,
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

/** Bytes of one output line that are read to find a step. A step header is far shorter. */
const MAX_STEP_LINE_BYTES = 4096;
/** Steps whose headers are remembered. When a build has more, the oldest are forgotten. */
const MAX_STEPS = 1000;

/**
 * Finds the failing step in the plain progress output of `docker buildx build`, as it comes and in
 * bounded memory. It reads the whole output, so it also knows a step whose header is in the part
 * the stored log leaves out.
 */
class StepTracker {
  readonly #headers = new Map<string, string>();
  #failedId: string | undefined;
  #quoted: string | undefined;
  #line: Buffer[] = [];
  #lineBytes = 0;

  write(chunk: Buffer): void {
    let rest = chunk;
    for (let end = rest.indexOf(0x0a); end >= 0; end = rest.indexOf(0x0a)) {
      this.#hold(rest.subarray(0, end));
      this.end();
      rest = rest.subarray(end + 1);
    }
    this.#hold(rest);
  }

  /** Reads the line held so far, as at a line break or at the end of the output. */
  end(): void {
    if (this.#lineBytes === 0) return;
    const line = sanitize(Buffer.concat(this.#line).toString()).trimEnd();
    this.#line = [];
    this.#lineBytes = 0;
    this.#read(line);
  }

  /** The step that failed: by its id, or as BuildKit quotes it after the failure. */
  get step(): string | null {
    const failed = this.#failedId === undefined ? undefined : this.#headers.get(this.#failedId);
    return failed ?? this.#quoted ?? null;
  }

  #hold(part: Buffer): void {
    const kept = part.subarray(0, MAX_STEP_LINE_BYTES - this.#lineBytes);
    if (kept.length === 0) return;
    // A copy, so a short line does not keep the whole chunk it came in.
    this.#line.push(Buffer.from(kept));
    this.#lineBytes += kept.length;
  }

  #read(line: string): void {
    const [, id, header] = STEP_HEADER.exec(line) ?? [];
    if (id !== undefined && header !== undefined && !this.#headers.has(id)) {
      this.#headers.set(id, shorten(header, MAX_STEP));
      const oldest = this.#headers.keys().next();
      if (this.#headers.size > MAX_STEPS && !oldest.done) this.#headers.delete(oldest.value);
    }
    const failedId = STEP_ERROR.exec(line)?.[1];
    if (failedId !== undefined) this.#failedId = failedId;
    const quoted = FAILED_STEP.exec(line)?.[1];
    if (quoted !== undefined) this.#quoted = shorten(quoted, MAX_STEP);
  }
}

/** What an agent needs to fix a failed build: the service, the step and the last lines. */
export function summarizeFailure(service: string, step: string | null, log: string): BuildFailure {
  const lines = log.split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  return {
    service,
    step,
    lines: lines.slice(-FAILURE_LINES).map((line) => shorten(line, MAX_SUMMARY_LINE)),
    untrusted: true,
  };
}
