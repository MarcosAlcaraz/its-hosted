import { describe, expect, it } from 'vitest';
import { BoundedLog, failingStep, sanitize } from '../../src/builds/log.js';

describe('BoundedLog', () => {
  it('keeps the start and the end of a very long log, with a marker between them', () => {
    const log = new BoundedLog(1000);
    for (let line = 0; line < 500; line += 1) {
      log.append(Buffer.from(`line ${String(line).padStart(3, '0')}\n`));
    }
    const { text, omittedBytes } = log.snapshot();
    const lines = text.split('\n');

    expect(lines[0]).toBe('line 000');
    expect(lines.at(-2)).toBe('line 499');
    const marker = lines.findIndex((line) => line.startsWith('[its-hosted:'));
    expect(lines[marker]).toBe(`[its-hosted: ${omittedBytes} bytes of output left out]`);
    expect(lines[marker + 1]).toMatch(/^line \d{3}$/);
    // Everything appended is either kept or counted.
    const kept = Buffer.byteLength(text) - Buffer.byteLength(`${lines[marker]}\n`);
    expect(kept + omittedBytes).toBe(500 * 9);
    expect(Buffer.byteLength(text)).toBeLessThan(1100);
  });

  it('keeps the end of a last line too long for the tail, after the marker', () => {
    const log = new BoundedLog(1000);
    log.append(Buffer.from('first line\n'));
    log.append(Buffer.from(`${'x'.repeat(5000)} the end\n`));
    const { text, omittedBytes } = log.snapshot();
    const lines = text.split('\n');

    expect(lines[0]).toBe('first line');
    expect(lines[1]).toBe(`[its-hosted: ${omittedBytes} bytes of output left out]`);
    expect(lines[2]).toMatch(/^x+ the end$/);
    expect(lines[3]).toBe('');
    expect(Buffer.byteLength(text)).toBeLessThan(1100);
  });

  it('replaces client tokens, also when one is split between chunks', () => {
    const token = `ih_${'Ab9_-'.repeat(8)}xyz`;
    const log = new BoundedLog(1000);
    log.append(Buffer.from(`token: ${token.slice(0, 1)}`));
    log.append(Buffer.from(token.slice(1, 20)));
    // While the output may still continue a token, its start is not shown.
    expect(log.snapshot().text).toBe('token: ');
    log.append(Buffer.from(`${token.slice(20)} done\nsecond ${token}\x1b[0m\n`));
    log.append(Buffer.from('ih_short'));
    log.end();
    expect(log.snapshot().text).toBe('token: [redacted] done\nsecond [redacted]\nih_short');
  });

  it('keeps a short log whole', () => {
    const log = new BoundedLog(1000);
    log.append(Buffer.from('a\n'));
    log.append(Buffer.from('b\n'));
    expect(log.snapshot()).toEqual({ text: 'a\nb\n', omittedBytes: 0 });
  });
});

describe('sanitize', () => {
  it('drops terminal escapes, control characters and direction overrides', () => {
    expect(sanitize('\x1b[31mred\x1b[0m\r\nnext\x07 \u202eevil\ttab')).toBe('red\nnext evil\ttab');
  });

  it('replaces a token that a control character split', () => {
    expect(sanitize(`ih_${'a'.repeat(20)}\x1b[1m${'b'.repeat(23)}`)).toBe('[redacted]');
  });
});

describe('failingStep', () => {
  it('falls back to the step BuildKit quotes after a failure when its first line was left out', () => {
    expect(
      failingStep([
        '[its-hosted: 100 bytes of output left out]',
        '#8 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 2',
        '------',
        ' > [build 3/5] RUN pnpm build:',
        '0.512 error TS2322',
        '------',
      ]),
    ).toBe('[build 3/5] RUN pnpm build');
    expect(failingStep(['ERROR: failed to read dockerfile'])).toBeNull();
  });
});
