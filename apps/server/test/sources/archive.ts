import { gzipSync } from 'node:zlib';
import { Header, Pax, type HeaderData } from 'tar';

/** One entry of a test archive. Without `body`, a file holds `size` zero bytes. */
export interface TestEntry {
  path: string;
  type?: NonNullable<HeaderData['type']>;
  body?: string;
  size?: number;
  mode?: number;
  linkpath?: string;
}

const BLOCK = 512;

/** A plain tar, written block by block so tests can make archives no packer would. */
export function tarOf(entries: readonly TestEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? 'File';
    const body = Buffer.from(entry.body ?? '');
    const size = type === 'File' ? (entry.body === undefined ? (entry.size ?? 0) : body.length) : 0;
    const fields: HeaderData = {
      path: entry.path,
      mode: entry.mode ?? (type === 'Directory' ? 0o755 : 0o644),
      uid: 0,
      gid: 0,
      size,
      mtime: new Date(0),
      type,
      uname: '',
      gname: '',
      ...(entry.linkpath === undefined ? {} : { linkpath: entry.linkpath }),
    };
    const block = Buffer.alloc(BLOCK);
    if (new Header(fields).encode(block)) {
      parts.push(Buffer.from(new Pax({ path: entry.path, mtime: new Date(0) }).encode()));
    }
    parts.push(block);
    if (size > 0) {
      parts.push(entry.body === undefined ? Buffer.alloc(size) : body);
      parts.push(Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

export function archiveOf(entries: readonly TestEntry[]): Buffer {
  return gzipSync(tarOf(entries));
}
