import { sanitize } from '../builds/log.js';
import { dropTokenStart } from '../redact.js';

/** Longest line, in characters. The rest of a longer line is left out. */
export const MAX_LINE_CHARS = 4096;
/** Most characters kept for one service. */
export const MAX_OUTPUT_CHARS = 256 * 1024;
/** Most bytes read of one line: a character that takes one place in a string has at most 3 bytes in UTF-8. */
const MAX_LINE_BYTES = 4 * MAX_LINE_CHARS;

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export interface RecentOutput {
  lines: string[];
  /** True when lines were shortened or left out because they were too large. */
  truncated: boolean;
}

/**
 * Collects the last lines a service printed, at most `limit`, without terminal escapes and values of client tokens and
 * owner sessions. They stay untrusted text. The output is read as it comes, in chunks of any size, and only the start
 * of the current line and the lines to return are held, so its size never matters. A carriage return ends a line, as a
 * line feed does.
 *
 * A line is cleaned as a whole, so a token that is split between two chunks is still found. When a line is too long to
 * be read whole, what could be the start of a token at the cut is left out with the rest.
 */
export class OutputTail {
  readonly #limit: number;
  readonly #line = Buffer.allocUnsafe(MAX_LINE_BYTES);
  #lineBytes = 0;
  /** The current line had more bytes than are read. */
  #cut = false;
  #afterReturn = false;
  readonly #lines: { text: string; shortened: boolean }[] = [];
  #chars = 0;
  /** Lines so far, also those that are not held any more. */
  #count = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  append(chunk: Buffer): void {
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index];
      const ends = byte === LINE_FEED || byte === CARRIAGE_RETURN;
      if (ends) {
        this.#hold(chunk.subarray(start, index));
        start = index + 1;
        // The line feed of a line that ended with both.
        if (!(byte === LINE_FEED && this.#afterReturn)) this.#endLine();
      }
      this.#afterReturn = byte === CARRIAGE_RETURN;
    }
    this.#hold(chunk.subarray(start));
  }

  /** The lines so far. Call it once the output has ended: a last line without an end counts too. */
  result(): RecentOutput {
    if (this.#lineBytes > 0) this.#endLine();
    return {
      lines: this.#lines.map(({ text }) => text),
      truncated:
        this.#lines.length < Math.min(this.#count, this.#limit) ||
        this.#lines.some(({ shortened }) => shortened),
    };
  }

  #hold(part: Buffer): void {
    const copied = part.copy(this.#line, this.#lineBytes);
    this.#lineBytes += copied;
    if (copied < part.length) this.#cut = true;
  }

  #endLine(): void {
    const clean = sanitize(this.#line.toString('utf8', 0, this.#lineBytes));
    const read = this.#cut ? dropTokenStart(clean) : clean;
    const shortened = this.#cut || read.length > MAX_LINE_CHARS;
    const text = shortened ? `${read.slice(0, MAX_LINE_CHARS)}…` : read;
    this.#lineBytes = 0;
    this.#cut = false;
    this.#count += 1;
    this.#lines.push({ text, shortened });
    this.#chars += text.length + 1;
    while (this.#lines.length > this.#limit || this.#chars > MAX_OUTPUT_CHARS) {
      this.#chars -= (this.#lines.shift()?.text.length ?? 0) + 1;
    }
  }
}
