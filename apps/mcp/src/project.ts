import { posix } from 'node:path';
import {
  MANIFEST_FILE,
  ManifestError,
  parseManifest,
  type Manifest,
  type Service,
} from '@its-hosted/contracts';
import { PackError, selectFiles, type BoundFolder, type Selection } from '@its-hosted/packer';
import { ClientError } from './errors.js';
import { assertSameFolder, type AllowedFolder } from './folders.js';

/** The server refuses larger manifests too. */
const MAX_MANIFEST_BYTES = 256 * 1024;

export const EXAMPLE_MANIFEST = `name: my-app
services:
  web:
    path: .
    dockerfile: Dockerfile
    port: 8080
    route: /
`;

export function exampleDockerfile(port = 8080): string {
  return `FROM node:24-alpine
WORKDIR /app
COPY . .
RUN npm ci --omit=dev
USER node
EXPOSE ${port}
CMD ["node", "server.js"]
`;
}

const LISTEN =
  'The program must listen on 0.0.0.0 and on the "port" of the service, 1024 or higher, because containers run without extra privileges.';

/** A project that has what a deploy needs, and the files that would be uploaded. */
export interface Project {
  manifest: Manifest;
  selection: Selection;
}

/** File names are untrusted text. As JSON, a line break or a quote in one cannot be mistaken for the text around it. */
export function listPaths(paths: readonly string[]): string {
  return paths.map((path) => JSON.stringify(path)).join('\n');
}

/**
 * Reads the manifest, chooses the files and checks that each service has its Dockerfile among them, so a deploy that
 * cannot work ends here with what is missing. The server checks everything again.
 *
 * Everything is read from the folder that was opened, also what an error shows. When `signal` aborts, the rest is not
 * read.
 */
export async function readProject(allowed: AllowedFolder, signal: AbortSignal): Promise<Project> {
  signal.throwIfAborted();
  const text = await readManifest(allowed.folder, signal);
  signal.throwIfAborted();
  if (text === undefined) {
    throw new ClientError(
      'project',
      `The file ${MANIFEST_FILE} is missing in the folder. Nothing was uploaded.`,
      `Create ${MANIFEST_FILE} in the folder, and a Dockerfile for each service. Then deploy again.\n\nExample of ${MANIFEST_FILE}:\n\n${EXAMPLE_MANIFEST}\nExample of a Dockerfile:\n\n${exampleDockerfile()}\n${LISTEN}`,
    );
  }
  let manifest: Manifest;
  try {
    manifest = parseManifest(text);
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    throw new ClientError(
      'project',
      `${error.message}\nNothing was uploaded.`,
      `Correct ${MANIFEST_FILE} and deploy again.`,
    );
  }
  let selection: Selection;
  try {
    selection = await selectFiles(allowed.folder, { signal });
  } catch (error) {
    throw error instanceof PackError ? packingProblem(error) : error;
  }
  await assertSameFolder(allowed);
  const uploaded = new Set(selection.files.map((file) => file.path));
  if (!uploaded.has(MANIFEST_FILE)) {
    throw new ClientError(
      'project',
      `An ignore file leaves out ${MANIFEST_FILE}. Nothing was uploaded.`,
      'Correct .gitignore or .dockerignore: both decide what is uploaded.',
    );
  }
  const missing = Object.entries(manifest.services).filter(
    ([, service]) => !uploaded.has(dockerfileOf(service)),
  );
  if (missing.length > 0) {
    const names = missing.map(([name]) => name).join(', ');
    throw new ClientError(
      'project',
      `The Dockerfile is missing for: ${names}. Nothing was uploaded.`,
      `Create each file at the path below, relative to the folder, or correct "path" and "dockerfile" of the service. A file that .gitignore or .dockerignore leaves out is missing too. Then deploy again.\n\nExample of a Dockerfile:\n\n${exampleDockerfile(missing[0]?.[1].port)}\n${LISTEN}`,
      {
        source: `paths of the missing files, from ${MANIFEST_FILE}`,
        text: listPaths(missing.map(([, service]) => dockerfileOf(service))),
      },
    );
  }
  return { manifest, selection };
}

/** The Dockerfile of a service, relative to the project folder as the packer writes paths. */
function dockerfileOf(service: Service): string {
  return posix.join(service.path, service.dockerfile);
}

/** A problem that the packer found, with the names of the files apart. */
export function packingProblem(error: PackError): ClientError {
  return new ClientError(
    'project',
    `${error.message} Nothing was deployed.`,
    undefined,
    error.paths.length === 0
      ? undefined
      : { source: 'names of files of the project', text: listPaths(error.paths) },
  );
}

/** The text of the manifest, or `undefined` when there is none. A link is not followed, as in the packer. */
async function readManifest(folder: BoundFolder, signal: AbortSignal): Promise<string | undefined> {
  const unreadable = (reason: string): ClientError =>
    new ClientError('project', `${MANIFEST_FILE} ${reason}. Nothing was uploaded.`);
  try {
    const handle = await folder.open(MANIFEST_FILE);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw unreadable('is not a regular file');
      if (stats.size > MAX_MANIFEST_BYTES) throw unreadable('is larger than 256 KiB');
      return await handle.readFile({ encoding: 'utf8', signal });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ClientError) throw error;
    if (error instanceof PackError) throw packingProblem(error);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw unreadable(code === 'ELOOP' ? 'is a link, and links are not followed' : 'cannot be read');
  }
}
