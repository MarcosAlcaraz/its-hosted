import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Parser, type EntryData } from 'tar';
import type { SourceLimits } from '../config.js';

export type SourceErrorCode = 'invalid_archive' | 'source_too_large';

/**
 * An archive that was refused. Messages are fixed texts: entry names and contents come from the
 * client and never appear in an answer or a log.
 */
export class SourceError extends Error {
  override readonly name = 'SourceError';
  readonly code: SourceErrorCode;

  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = (message: string): SourceError => new SourceError('invalid_archive', message);
const tooLarge = (message: string): SourceError => new SourceError('source_too_large', message);

/** PAX and GNU long names above this are not read. Paths are far shorter. */
const MAX_META_ENTRY = 64 * 1024;
/** Room in the decompressed tar for headers and padding: per entry, and for the end blocks. */
const ENTRY_OVERHEAD = 4 * 1024;
const END_OVERHEAD = 1024 * 1024;
const MAX_NAME_BYTES = 255;

const FILE_TYPES = new Set(['File', 'OldFile']);
const LINK_TYPES = new Set(['Link', 'SymbolicLink']);

export interface ExtractResult {
  /** `sha256:<hex>` of the compressed bytes received. */
  digest: string;
  fileCount: number;
  sizeBytes: number;
}

/**
 * The entry's path inside the target folder, with `.` and empty parts removed, or `undefined`
 * when it is absolute, leaves the folder, or cannot be a file name.
 */
export function confinedPath(raw: string): string | undefined {
  if (raw.startsWith('/') || raw.includes('\0')) return undefined;
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..' || Buffer.byteLength(part) > MAX_NAME_BYTES)) {
    return undefined;
  }
  return parts.join('/');
}

/** Writes the entries of a plain tar stream into `dir`, checking every entry and every limit. */
class EntryWriter {
  readonly #dir: string;
  readonly #limits: SourceLimits;
  readonly #parser = new Parser({ strict: true, maxMetaEntrySize: MAX_META_ENTRY });
  readonly #paths = new Set<string>();
  #file: FileHandle | undefined;
  #ended = false;
  entries = 0;
  files = 0;
  bytes = 0;

  constructor(dir: string, limits: SourceLimits) {
    this.#dir = dir;
    this.#limits = limits;
  }

  async push(chunk: Uint8Array): Promise<void> {
    // Anything after the end of the archive, such as the padding some tools add, is not read.
    if (this.#ended) return;
    this.#parser.push(chunk);
    await this.#drain();
  }

  async end(): Promise<void> {
    if (!this.#ended) {
      this.#parser.end();
      await this.#drain();
    }
    if (!this.#ended) throw invalid('The archive ends before its last entry.');
    if (this.files === 0) throw invalid('The archive has no files.');
  }

  /** Closes the file being written. The caller removes the folder. */
  async abort(): Promise<void> {
    const file = this.#file;
    this.#file = undefined;
    await file?.close().catch(() => {});
  }

  #next(): ReturnType<Parser['next']> {
    try {
      return this.#parser.next();
    } catch {
      throw invalid('The archive is not a valid tar file.');
    }
  }

  async #drain(): Promise<void> {
    for (let event = this.#next(); event !== undefined; event = this.#next()) {
      switch (event.type) {
        case 'entry':
          await this.#open(event.entry);
          break;
        case 'body':
          if (this.#file !== undefined) await this.#file.write(event.data);
          break;
        case 'entryEnd':
          await this.#close();
          break;
        case 'end':
          this.#ended = true;
          return;
      }
    }
  }

  async #close(): Promise<void> {
    const file = this.#file;
    this.#file = undefined;
    await file?.close();
  }

  async #open(entry: EntryData): Promise<void> {
    const isFile = FILE_TYPES.has(entry.type);
    if (!isFile && entry.type !== 'Directory') {
      throw invalid(
        LINK_TYPES.has(entry.type)
          ? 'The archive contains a link. Only regular files and folders are accepted.'
          : 'The archive contains an entry that is not a regular file or folder.',
      );
    }
    const path = confinedPath(entry.path);
    if (path === undefined) {
      throw invalid('The archive contains an absolute path or a path that leaves its folder.');
    }
    // `./` stands for the folder itself.
    if (path === '' && !isFile) return;
    if (path === '') throw invalid('The archive contains an entry without a name.');
    if (this.#paths.has(path)) throw invalid('The archive contains the same path twice.');
    this.#paths.add(path);

    this.entries += 1;
    if (this.entries > this.#limits.maxFiles) {
      throw tooLarge(`The archive has more than ${this.#limits.maxFiles} files and folders.`);
    }
    const target = join(this.#dir, path);
    if (!isFile) {
      if (entry.size > 0) throw invalid('The archive contains a folder with content.');
      await conflictsAreInvalid(mkdir(target, { recursive: true, mode: 0o755 }));
      return;
    }
    this.bytes += entry.size;
    if (this.bytes > this.#limits.maxExtractedBytes) {
      throw tooLarge(
        `The extracted files are larger than ${this.#limits.maxExtractedBytes} bytes.`,
      );
    }
    this.files += 1;
    await conflictsAreInvalid(mkdir(dirname(target), { recursive: true, mode: 0o755 }));
    // Nothing in the folder is a link, so the path cannot lead outside it; the flags make sure.
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const mode = ((entry.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644;
    this.#file = await conflictsAreInvalid(open(target, flags, mode));
  }
}

const CONFLICTS = new Set(['EEXIST', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENAMETOOLONG']);

/** A file where a folder is needed, or the other way round, comes from the archive. */
async function conflictsAreInvalid<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (CONFLICTS.has(String((error as NodeJS.ErrnoException).code))) {
      throw invalid('The archive contains paths that conflict with each other.');
    }
    throw error;
  }
}

const CLOSED_EARLY = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ECONNABORTED']);

function errorCode(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code);
}

/**
 * Streams a gzip-compressed tar into the empty folder `dir`. Only regular files and folders are
 * accepted; links, devices, absolute paths, `..` and repeated paths are refused. Stops as soon as
 * a limit is passed. On failure the caller removes `dir`, which may hold part of the archive.
 */
export async function extractArchive(
  input: Readable,
  dir: string,
  limits: SourceLimits,
  signal: AbortSignal,
): Promise<ExtractResult> {
  const hash = createHash('sha256');
  const writer = new EntryWriter(dir, limits);
  const maxTarBytes = limits.maxExtractedBytes + limits.maxFiles * ENTRY_OVERHEAD + END_OVERHEAD;
  let compressed = 0;
  let decompressed = 0;

  const measure = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressed += chunk.length;
      if (compressed > limits.maxUploadBytes) {
        callback(tooLarge(`The upload is larger than ${limits.maxUploadBytes} bytes.`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      input,
      measure,
      createGunzip(),
      async (source: AsyncIterable<Buffer>) => {
        for await (const chunk of source) {
          decompressed += chunk.length;
          if (decompressed > maxTarBytes) {
            throw tooLarge(
              `The extracted files are larger than ${limits.maxExtractedBytes} bytes.`,
            );
          }
          await writer.push(chunk);
        }
        await writer.end();
      },
      { signal },
    );
  } catch (error) {
    await writer.abort();
    if (error instanceof SourceError || signal.aborted) throw error;
    const code = errorCode(error);
    if (code.startsWith('Z_')) throw invalid('The upload is not a valid gzip file.');
    if (CLOSED_EARLY.has(code)) throw invalid('The upload ended early.');
    throw error;
  }
  return {
    digest: `sha256:${hash.digest('hex')}`,
    fileCount: writer.files,
    sizeBytes: writer.bytes,
  };
}
