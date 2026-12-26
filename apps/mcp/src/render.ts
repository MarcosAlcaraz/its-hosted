import {
  PRODUCT_NAME,
  ReleaseFailedResultSchema,
  ReleaseResultSchema,
  type AppLogs,
  type AppStatus,
  type AppSummary,
  type Operation,
  type ReleaseFailure,
  type ServerStatus,
  type ServiceStatus,
} from '@its-hosted/contracts';
import { summarize } from '@its-hosted/packer';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ClientError, type UntrustedText } from './errors.js';
import { listPaths, type Project } from './project.js';
import { keepEnd, MAX_UNTRUSTED_CHARS, toolResult } from './text.js';

/* What each tool answers. Facts first, then what to do next. */

/** Files that a dry run lists. */
const LISTED_FILES = 500;

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** A name made or checked by the server. Checked again, because it is shown as text of this client. */
function named(name: string): string {
  return NAME.test(name) ? name : '(unexpected name)';
}

function size(bytes: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

export function serverText({ version, uptimeSeconds, memory, disk }: ServerStatus): string {
  return [
    `${PRODUCT_NAME} ${version} has been running for ${Math.floor(uptimeSeconds / 60)} minutes.`,
    `Memory: ${size(memory.freeBytes)} free of ${size(memory.totalBytes)}.`,
    `Disk: ${size(disk.freeBytes)} free of ${size(disk.totalBytes)}.`,
  ].join('\n');
}

export function appsText(apps: readonly AppSummary[]): string {
  if (apps.length === 0) return 'There are no apps yet. Use deploy to create one.';
  return apps
    .map(({ name, state, release, address }) =>
      [
        `${named(name)}: ${state}`,
        ...(release === null ? [] : [`release ${named(release)}`]),
        ...(address === null ? [] : [`private address ${address}`]),
      ].join(', '),
    )
    .join('\n');
}

function serviceText(service: ServiceStatus): string {
  const { memoryMiB, cpus, pids } = service.resources;
  return [
    `- ${named(service.name)}: ${service.state}`,
    ...(service.route === null ? [] : [`route ${service.route}`]),
    ...(service.port === null ? [] : [`port ${service.port}`]),
    ...(service.exitCode === null ? [] : [`exit code ${service.exitCode}`]),
    ...(service.oomKilled ? ['it ran out of memory'] : []),
    `${service.restartCount} restarts`,
    `limits ${memoryMiB} MiB, ${cpus} CPUs, ${pids} processes`,
  ].join(', ');
}

export function appResult(app: AppStatus): CallToolResult {
  const [newest] = app.releases;
  const lines = [
    `App: ${named(app.name)}`,
    `State: ${app.state}`,
    `Release: ${app.release === null ? 'none' : named(app.release)}`,
    `Private address: ${app.address ?? 'none'}`,
    ...(app.operation === null
      ? []
      : [`Changing now: ${kindName(app.operation.kind)}, operation "${app.operation.id}"`]),
    ...(app.services.length === 0 ? [] : ['Services:', ...app.services.map(serviceText)]),
    ...(app.releases.length === 0 ? [] : ['Releases, newest first:']),
    ...app.releases.map(({ name, state, createdAt, rollbackOf, error }) =>
      [
        `- ${named(name)}: ${state}, created ${createdAt}`,
        ...(rollbackOf === undefined ? [] : [`rollback to ${named(rollbackOf)}`]),
        ...(error === undefined ? [] : [`${error.message} [${error.code}]`]),
      ].join(', '),
    ),
    ...app.notices.map((notice) => `Note: ${notice}`),
  ];
  return toolResult(lines.join('\n'), {
    untrusted: newest?.state === 'failed' ? failureOutput(newest.failure) : [],
  });
}

export function logsResult({ app, release, services }: AppLogs): CallToolResult {
  const share = Math.floor(MAX_UNTRUSTED_CHARS / Math.max(1, services.length));
  const silent = services.filter(({ lines }) => lines.length === 0);
  const cut = services.filter(({ truncated }) => truncated);
  const list = (some: typeof services): string =>
    some.map(({ service }) => named(service)).join(', ');
  return toolResult(
    [
      `Recent output of ${named(app)}, release ${named(release)}.`,
      ...(silent.length === 0 ? [] : [`No output from: ${list(silent)}.`]),
      ...(cut.length === 0 ? [] : [`Shortened because it was too large: ${list(cut)}.`]),
    ].join('\n'),
    {
      untrusted: services
        .filter(({ lines }) => lines.length > 0)
        .map(({ service, lines }) => ({
          source: `output of the service ${named(service)}`,
          text: keepEnd(lines.join('\n'), share - 200),
        })),
    },
  );
}

export function dryRunResult({ manifest, selection }: Project): CallToolResult {
  const { fileCount, totalBytes, largestFiles, secretFilesKept } = summarize(selection);
  const files = selection.files.slice(0, LISTED_FILES);
  const largest = largestFiles.map(
    ({ path, size: bytes }) => `${JSON.stringify(path)} ${size(bytes)}`,
  );
  return toolResult(
    [
      `Dry run for ${manifest.name}: nothing was sent.`,
      `A deploy would upload ${fileCount} files, ${size(totalBytes)} before compression.`,
      `Services: ${Object.keys(manifest.services).join(', ')}.`,
      `${secretFilesKept.length} files or folders look like secrets and always stay on this computer.`,
      'To leave out more files, add them to .gitignore or .dockerignore.',
    ].join('\n'),
    {
      untrusted: [
        { source: 'names of the largest files', text: largest.join('\n') },
        {
          source:
            files.length < fileCount
              ? `names of the first ${files.length} of ${fileCount} files that would be uploaded`
              : 'names of the files that would be uploaded',
          text: listPaths(files.map(({ path }) => path)),
        },
        ...(secretFilesKept.length === 0
          ? []
          : [
              {
                source: 'names of the files and folders that stay on this computer',
                text: listPaths(secretFilesKept.slice(0, LISTED_FILES)),
              },
            ]),
      ],
    },
  );
}

const KIND_NAMES = new Map([
  ['app.deploy', 'deploy'],
  ['app.rollback', 'rollback'],
  ['app.stop', 'stop'],
  ['app.start', 'start'],
  ['app.delete', 'deletion'],
]);

function kindName(kind: string): string {
  return KIND_NAMES.get(kind) ?? 'other change';
}

/** What a failed operation leaves behind. */
const AFTER_FAILURE = new Map([
  [
    'app.deploy',
    'The new release did not receive traffic. If the app had a release running before, that one keeps serving. Correct the project and deploy again.',
  ],
  [
    'app.rollback',
    'The current release was not replaced. app_status lists the releases of the app.',
  ],
]);

/** The result of an operation that has ended. */
export function operationResult(operation: Operation): CallToolResult {
  const { kind, status, result, error } = operation;
  const subject = `The ${kindName(kind)} of ${named(operation.target)}`;
  if (status === 'failed') {
    const failed = ReleaseFailedResultSchema.safeParse(result);
    const after = AFTER_FAILURE.get(kind);
    return toolResult(
      [
        `${subject} failed: ${error?.message ?? 'The server gave no reason.'} [${error?.code ?? 'internal'}]`,
        ...(failed.success ? [`Release: ${named(failed.data.release)}`] : []),
        ...(after === undefined ? [] : [after]),
      ].join('\n'),
      { isError: true, untrusted: failed.success ? failureOutput(failed.data.failure) : [] },
    );
  }
  const done = ReleaseResultSchema.safeParse(result);
  if (!done.success) return toolResult(`${subject} succeeded.`);
  const { app, release, address, notices } = done.data;
  return toolResult(
    [
      `${subject} succeeded.`,
      `App: ${named(app)}`,
      `Release: ${named(release)}`,
      `Private address: ${address ?? 'none, because no service has a route'}`,
      ...notices.map((notice) => `Note: ${notice}`),
    ].join('\n'),
  );
}

/** The step and the last lines of what failed. */
function failureOutput(failure: ReleaseFailure | undefined): UntrustedText[] {
  if (failure === undefined) return [];
  const step = failure.step ?? null;
  const lines = [...(step === null ? [] : [`Step: ${step}`]), ...failure.lines];
  if (lines.length === 0) return [];
  const source =
    failure.buildId === undefined ? 'last output of the service' : 'last output of the build';
  return [{ source, text: lines.join('\n') }];
}

/** For an operation that goes on after the call has returned. */
export function pendingResult(id: string, state: 'uploading' | 'running'): CallToolResult {
  return toolResult(
    [
      state === 'uploading'
        ? 'The project is still being uploaded. The deploy goes on by itself while the coding agent stays open.'
        : 'The operation is still running. It goes on in the server by itself.',
      `Operation: ${id}`,
      `To see how it ends, call app_status with operation "${id}". It waits up to 50 seconds. Do not start it again.`,
    ].join('\n'),
  );
}

/** For an operation that was accepted and could then not be followed. */
export function lostResult(id: string, error: unknown): CallToolResult {
  const reason = error instanceof ClientError ? ` ${error.message}` : '';
  return toolResult(
    [
      `The server accepted the operation, but it could not be followed to its end.${reason}`,
      `Operation: ${id}`,
      `It goes on in the server. Call app_status with operation "${id}" to see how it ends. Do not start it again.`,
    ].join('\n'),
    { isError: true },
  );
}
