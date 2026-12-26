import { sanitize } from '../builds/log.js';

/** Longest line, in characters. The rest of a longer line is left out. */
export const MAX_LINE_CHARS = 4096;
/** Most characters returned for one service. */
export const MAX_OUTPUT_CHARS = 256 * 1024;

export interface RecentOutput {
  lines: string[];
  /** True when lines were shortened or left out because they were too large. */
  truncated: boolean;
}

/**
 * The last lines a service printed, at most `limit`, without terminal escapes and client token values. The lines are
 * counted after that cleaning, because a carriage return becomes a line break. They stay untrusted text.
 */
export function recentOutput(text: string, limit: number): RecentOutput {
  const all = sanitize(text).split('\n');
  if (all.at(-1) === '') all.pop();
  const lines: string[] = [];
  let size = 0;
  let truncated = false;
  for (const line of all.slice(-limit).reverse()) {
    const kept = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    size += kept.length + 1;
    if (size > MAX_OUTPUT_CHARS) {
      truncated = true;
      break;
    }
    if (kept !== line) truncated = true;
    lines.push(kept);
  }
  return { lines: lines.reverse(), truncated };
}
