import { describe, expect, it } from 'vitest';
import { BoundedLog, MIN_LOG_BYTES, sanitize } from '../../src/builds/log.js';

/** The stored log of `chunks`, after asserting that it fits in `max` bytes as UTF-8. */
function stored(max: number, chunks: Buffer[]) {
  const log = new BoundedLog(max);
  for (const chunk of chunks) log.append(chunk);
  log.end();
  const result = log.snapshot();
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(max);
  return result;
}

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
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1000);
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
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1000);
  });

  it.each([300, 1000, 4096])(
    'never stores more than its limit of %i bytes, marker included',
    (max) => {
      const line = Buffer.from(`${'y'.repeat(10 * max)}\n`);
      const { text, omittedBytes } = stored(max, [line]);
      expect(text).toMatch(/^y+\n\[its-hosted: \d+ bytes of output left out\]\ny+\n$/);
      expect(Buffer.byteLength(text) + omittedBytes).toBeGreaterThanOrEqual(line.length);
    },
  );

  it('cuts multibyte characters only whole, also when a chunk splits one', () => {
    const euro = Buffer.from('€'.repeat(2000));
    // Chunks of 7 bytes split most of the three-byte characters.
    const chunks = Array.from({ length: Math.ceil(euro.length / 7) }, (_, index) =>
      euro.subarray(index * 7, index * 7 + 7),
    );
    const { text } = stored(1000, [...chunks, Buffer.from('\n')]);
    expect(text).not.toContain('\ufffd');
    const [start, marker, end] = text.split('\n');
    expect(start).toMatch(/^€+$/);
    expect(marker).toMatch(/^\[its-hosted: \d+ bytes of output left out\]$/);
    expect(end).toMatch(/^€+$/);
  });

  it('keeps malformed UTF-8 within the limit, even when its replacement characters are longer', () => {
    // Each byte becomes U+FFFD, three bytes in UTF-8: 900 bytes of output would be 2700.
    const short = stored(1000, [Buffer.alloc(900, 0xff)]);
    expect(short.text).toContain('[its-hosted:');
    expect(short.omittedBytes).toBeGreaterThan(0);
    stored(1000, [Buffer.alloc(50_000, 0xfe), Buffer.from('\n'), Buffer.alloc(9_000, 0xc3)]);
    stored(MIN_LOG_BYTES, [Buffer.alloc(MIN_LOG_BYTES, 0xff)]);
  });

  it('refuses a limit too small for the marker', () => {
    expect(() => new BoundedLog(MIN_LOG_BYTES - 1)).toThrow(TypeError);
  });

  it.each(['ih_', 'ihs_'])('replaces %s values, also when one is split anywhere', (prefix) => {
    const token = `${prefix}${'Ab9_-'.repeat(8)}xyz`;
    const log = new BoundedLog(1000);
    log.append(Buffer.from(`token: ${token.slice(0, 1)}`));
    log.append(Buffer.from(token.slice(1, 20)));
    // While the output may still continue a token, its start is not shown.
    expect(log.snapshot().text).toBe('token: ');
    log.append(Buffer.from(`${token.slice(20)} done\nsecond ${token}\x1b[0m\n`));
    log.append(Buffer.from(`${prefix}short`));
    log.end();
    const redacted = 'token: [redacted] done\nsecond [redacted]\n';
    expect(log.snapshot().text).toBe(`${redacted}${prefix}short`);

    for (let cut = 1; cut < token.length; cut++) {
      const split = new BoundedLog(1000);
      split.append(Buffer.from(`a ${token.slice(0, cut)}`));
      expect(split.snapshot().text).toBe('a ');
      split.append(Buffer.from(`${token.slice(cut)} b`));
      split.end();
      expect(split.snapshot().text).toBe('a [redacted] b');
    }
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

describe('failing step', () => {
  function stepOf(chunks: string[]): string | null {
    const log = new BoundedLog(1000);
    for (const chunk of chunks) log.append(Buffer.from(chunk));
    log.end();
    return log.failingStep;
  }

  it('is known even when the stored log leaves out the line that opens it', () => {
    const log = new BoundedLog(1000);
    const noise = (step: number) =>
      Array.from({ length: 200 }, (_, index) => `#${step} 0.${index} output\n`).join('');
    log.append(Buffer.from(`#7 [build 2/5] COPY . .\n${noise(7)}#8 [build 3`));
    log.append(Buffer.from(`/5] RUN pnpm \x1b[1mbuild\r\n${noise(8)}`));
    log.append(Buffer.from('#8 ERROR: process did not complete successfully: exit code: 2'));
    log.end();

    expect(log.snapshot().text).not.toContain('[build 3/5]');
    expect(log.failingStep).toBe('[build 3/5] RUN pnpm build');
  });

  it('is the one BuildKit quotes after the failure when its header never came', () => {
    expect(
      stepOf([
        '#8 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 2\n',
        '------\n > [build 3/5] RUN pnpm build:\n0.512 error TS2322\n------\n',
      ]),
    ).toBe('[build 3/5] RUN pnpm build');
    expect(stepOf(['ERROR: failed to read dockerfile\n'])).toBeNull();
  });

  it('keeps few and short headers, however many and long the lines are', () => {
    const steps = Array.from({ length: 1500 }, (_, id) => `#${id} [step ${id}] RUN true\n`);
    expect(stepOf([...steps, '#0 ERROR: failed\n'])).toBeNull();
    expect(stepOf([...steps, '#1499 ERROR: failed\n'])).toBe('[step 1499] RUN true');
    const long = stepOf([`#1 [a 1/1] RUN ${'x'.repeat(100_000)}\n`, '#1 ERROR: failed\n']);
    expect(long?.length).toBeLessThanOrEqual(513);
  });
});
