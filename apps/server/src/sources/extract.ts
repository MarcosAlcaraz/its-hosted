import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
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
/** Linux's `PATH_MAX` less its final NUL. A longer path cannot be created, so it is not split. */
export const MAX_PATH_BYTES = 4095;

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

/** The part of `FileHandle` that writes. */
export interface ChunkWriter {
  write(data: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
}

/**
 * Writes all of `data` at the file's position. A write may take fewer bytes than it was given,
 * so it is repeated with the rest; a write that takes nothing fails instead of looping.
 */
export async function writeAll(file: ChunkWriter, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    if (!(bytesWritten > 0)) throw new Error('A file of the source could not be written.');
    offset += bytesWritten;
  }
}

/** Writes the entries of a plain tar stream into `dir`, checking every entry and every limit. */
class EntryWriter {
  readonly #dir: string;
  readonly #limits: SourceLimits;
  readonly #parser = new Parser({ strict: true, maxMetaEntrySize: MAX_META_ENTRY });
  /** Paths named by an entry of the archive, `''` for the folder itself. Each may appear once. */
  readonly #paths = new Set<string>();
  /** Folders created so far, named by an entry or needed by one. */
  readonly #folders = new Set<string>();
  #file: FileHandle | undefined;
  #ended = false;
  /** Files and folders created, plus the entry for the folder itself if there is one. */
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
    // The empty blocks that close a tar were not seen: it was cut short, and a missing entry would
    // go unnoticed. The parser alone accepts an archive cut between entries or inside a header.
    if (!this.#ended) throw invalid('The archive ends before its end marker.');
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
          if (this.#file !== undefined) await writeAll(this.#file, event.data);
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
    // The size is added to the total, so a negative or missing one must never reach it.
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw invalid('The archive contains an entry with a size that is not valid.');
    }
    // Checked before the path is split, so a long PAX path costs no more than its own length.
    if (Buffer.byteLength(entry.path) > MAX_PATH_BYTES) {
      throw invalid(`The archive contains a path longer than ${MAX_PATH_BYTES} bytes.`);
    }
    const path = confinedPath(entry.path);
    if (path === undefined) {
      throw invalid('The archive contains an absolute path or a path that leaves its folder.');
    }
    if (path === '' && isFile) throw invalid('The archive contains an entry without a name.');
    if (!isFile && entry.size > 0) throw invalid('The archive contains a folder with content.');
    // `./`, `.` and their other spellings stand for the folder itself: one entry, like any path.
    if (this.#paths.has(path)) throw invalid('The archive contains the same path twice.');
    this.#paths.add(path);
    if (path === '') {
      this.#count(1);
      return;
    }

    // Every folder the entry needs counts as one of the files and folders, named or not, and is
    // counted before anything is created. A path deeper than the budget left is refused before
    // any prefix is built; each new prefix is then counted as soon as it is found, and grows the
    // previous one, so the work stays linear in the path's length.
    const parts = path.split('/');
    const depth = isFile ? parts.length - 1 : parts.length;
    const added = isFile ? 1 : 0;
    const remaining = this.#limits.maxFiles - this.entries;
    // At most every folder made so far is one of its prefixes; the others are all new.
    const fewestNew = Math.max(0, depth - this.#folders.size) + added;
    if (fewestNew > remaining) this.#count(fewestNew);
    const folders: string[] = [];
    let folder = '';
    for (let index = 0; index < depth; index += 1) {
      folder = index === 0 ? parts[0]! : `${folder}/${parts[index]!}`;
      if (!this.#folders.has(folder)) {
        folders.push(folder);
        if (folders.length + added > remaining) this.#count(folders.length + added);
      }
    }
    this.#count(folders.length + added);
    if (isFile) {
      this.bytes += entry.size;
      if (this.bytes > this.#limits.maxExtractedBytes) {
        throw tooLarge(
          `The extracted files are larger than ${this.#limits.maxExtractedBytes} bytes.`,
        );
      }
    }
    // One at a time, without `recursive`, so only counted folders are made.
    for (const folder of folders) {
      await conflictsAreInvalid(mkdir(join(this.#dir, folder), { mode: 0o755 }));
      this.#folders.add(folder);
    }
    if (!isFile) return;

    this.files += 1;
    // Nothing in the folder is a link, so the path cannot lead outside it; the flags make sure.
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const mode = ((entry.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644;
    this.#file = await conflictsAreInvalid(open(join(this.#dir, path), flags, mode));
  }

  #count(added: number): void {
    this.entries += added;
    if (this.entries > this.#limits.maxFiles) {
      throw tooLarge(`The archive has more than ${this.#limits.maxFiles} files and folders.`);
    }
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
 * Reads `input` into a stream of its own that a failed pipeline may destroy. `input` itself is
 * never destroyed, resumed or drained: on failure the caller decides what happens to the rest,
 * such as an HTTP request whose connection must survive until the answer is sent.
 */
function detached(input: Readable): { stream: PassThrough; release: () => void } {
  const stream = new PassThrough();
  const onError = (error: Error): void => {
    stream.destroy(error);
  };
  const onClose = (): void => {
    if (!input.readableEnded) {
      stream.destroy(Object.assign(new Error('The upload ended early.'), { code: 'ECONNRESET' }));
    }
  };
  input.on('error', onError);
  input.on('close', onClose);
  // The caller may do other work before extracting, and the client may disconnect meanwhile.
  // An input destroyed before this point has already emitted `close` and will not end the
  // stream, so it fails the same way here instead of leaving the extraction waiting.
  if (input.destroyed && !input.readableEnded) onClose();
  else input.pipe(stream);
  return {
    stream,
    release: () => {
      input.unpipe(stream);
      input.off('error', onError);
      input.off('close', onClose);
    },
  };
}

/**
 * Streams a gzip-compressed tar into the empty folder `dir`. Only regular files and folders are
 * accepted; links, devices, absolute paths, `..` and repeated paths are refused. Stops as soon as
 * a limit is passed. On failure the caller removes `dir`, which may hold part of the archive, and
 * handles what is left of `input`, which is paused but neither destroyed nor drained.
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

  const source = detached(input);
  try {
    await pipeline(
      source.stream,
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
  } finally {
    source.release();
  }
  return {
    digest: `sha256:${hash.digest('hex')}`,
    fileCount: writer.files,
    sizeBytes: writer.bytes,
  };
}
