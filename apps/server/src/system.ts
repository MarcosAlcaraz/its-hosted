import { statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

export interface Capacity {
  freeBytes: number;
  totalBytes: number;
}

/** Resources this installation can use. Injected so tests do not depend on the host. */
export interface SystemInfo {
  memory(): Capacity;
  /** Space on the file system that holds the data directory. */
  disk(): Capacity;
}

export function hostSystem(dataDir: string): SystemInfo {
  return {
    memory: () => ({ freeBytes: freemem(), totalBytes: totalmem() }),
    disk: () => {
      const stats = statfsSync(dataDir);
      return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
    },
  };
}
