import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseManifest, type Manifest } from '@its-hosted/contracts';
import type { BuildJob, BuildOptions, Builder } from '../../src/builds/builder.js';
import { newSourceId } from '../../src/sources/service.js';
import type { Store } from '../../src/store/store.js';

export const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
export const INSTANCE_ID = '0123456789abcdef';

export interface PendingBuild {
  job: BuildJob;
  options: BuildOptions;
  succeed(imageId?: string): void;
  fail(error: unknown): void;
}

/** A builder whose builds end when the test says so. */
export class FakeBuilder implements Builder {
  readonly started: PendingBuild[] = [];
  prepares = 0;
  prunes = 0;
  recovers = 0;
  /** Runs at each prune, such as freeing disk space. A prune lasts until what it returns settles. */
  onPrune: (signal: AbortSignal) => void | Promise<void> = () => {};
  /** Recovery at start lasts until this settles. */
  recovery: Promise<void> = Promise.resolve();
  readonly #waiting: ((build: PendingBuild) => void)[] = [];
  readonly #unclaimed: PendingBuild[] = [];

  async prepare(): Promise<void> {
    this.prepares += 1;
  }

  build(job: BuildJob, options: BuildOptions): Promise<{ imageId: string }> {
    return new Promise((resolve, reject) => {
      const pending: PendingBuild = {
        job,
        options,
        succeed: (imageId = IMAGE_ID) => resolve({ imageId }),
        fail: reject,
      };
      options.signal.addEventListener('abort', () => reject(options.signal.reason), {
        once: true,
      });
      this.started.push(pending);
      const waiting = this.#waiting.shift();
      if (waiting === undefined) this.#unclaimed.push(pending);
      else waiting(pending);
    });
  }

  async prune(signal: AbortSignal): Promise<void> {
    this.prunes += 1;
    await this.onPrune(signal);
  }

  async recover(): Promise<void> {
    this.recovers += 1;
    await this.recovery;
  }

  /** The next build the queue starts, in order, including one it has already started. */
  next(): Promise<PendingBuild> {
    const started = this.#unclaimed.shift();
    if (started !== undefined) return Promise.resolve(started);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
}

const MANIFEST = `
name: shop
services:
  web:
    path: web
    dockerfile: Dockerfile
  api:
    path: api
    dockerfile: Dockerfile
`;

/** A stored source with a manifest and two services, `web` and `api`. */
export function addSource(
  store: Store,
  dir: string,
  manifest = MANIFEST,
): { id: string; path: string; manifest: () => Manifest } {
  const id = newSourceId();
  const path = join(dir, id);
  for (const service of ['web', 'api']) {
    mkdirSync(join(path, service), { recursive: true });
    writeFileSync(join(path, service, 'Dockerfile'), 'FROM busybox\n');
  }
  writeFileSync(join(path, 'its-hosted.yaml'), manifest);
  store.sources.insert({
    id,
    digest: `sha256:${'0'.repeat(64)}`,
    fileCount: 5,
    sizeBytes: 100,
    createdBy: null,
    createdAt: new Date(0).toISOString(),
  });
  return { id, path, manifest: () => parseManifest(manifest) };
}
