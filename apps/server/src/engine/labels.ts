import { randomBytes } from 'node:crypto';

/** Labels that mark Docker objects as belonging to one It's Hosted installation. */
export const LABELS = {
  instance: 'its-hosted.instance',
  app: 'its-hosted.app',
  release: 'its-hosted.release',
  service: 'its-hosted.service',
  /** On containers: the id of the release network the container was created on. */
  network: 'its-hosted.network',
  /**
   * On volumes: the volume's own name. Volumes have no id, so a removal asks Docker to delete only the volume that
   * carries this label and the instance label; a volume created later under the same name without them is kept.
   */
  volume: 'its-hosted.volume',
} as const;

export type Labels = Readonly<Record<string, string>>;

const INSTANCE_ID_PATTERN = /^[a-f0-9]{16}$/;

/** A new random instance id. It is created once, at the first start of an installation. */
export function generateInstanceId(): string {
  return randomBytes(8).toString('hex');
}

export function isValidInstanceId(value: string): boolean {
  return INSTANCE_ID_PATTERN.test(value);
}

export function assertValidInstanceId(value: string): void {
  if (!isValidInstanceId(value)) {
    throw new TypeError('The instance id must be 16 lowercase hexadecimal characters.');
  }
}

/** True only when the object carries exactly this installation's instance label. */
export function isOwned(labels: Labels | null | undefined, instanceId: string): boolean {
  return labels?.[LABELS.instance] === instanceId;
}

/** True only when the object is this installation's and carries exactly this app and release. */
export function isOwnedByRelease(
  labels: Labels | null | undefined,
  instanceId: string,
  app: string,
  release: string,
): boolean {
  return (
    isOwned(labels, instanceId) &&
    labels?.[LABELS.app] === app &&
    labels[LABELS.release] === release
  );
}

export interface OwnerScope {
  app: string;
  release?: string;
  service?: string;
}

/** The label set for an object of this installation, optionally narrowed to an app, release and service. */
export function ownLabels(instanceId: string, scope?: OwnerScope): Record<string, string> {
  const labels: Record<string, string> = { [LABELS.instance]: instanceId };
  if (scope) {
    labels[LABELS.app] = scope.app;
    if (scope.release !== undefined) labels[LABELS.release] = scope.release;
    if (scope.service !== undefined) labels[LABELS.service] = scope.service;
  }
  return labels;
}

/** The label set for a volume of this installation. It records the volume name, see `LABELS.volume`. */
export function ownVolumeLabels(
  instanceId: string,
  name: string,
  scope?: OwnerScope,
): Record<string, string> {
  return { ...ownLabels(instanceId, scope), [LABELS.volume]: name };
}

/** True only when the volume carries this installation's label and a volume label with its own name. */
export function isOwnedVolume(
  labels: Labels | null | undefined,
  instanceId: string,
  name: string,
): boolean {
  return isOwned(labels, instanceId) && labels?.[LABELS.volume] === name;
}

export interface LabelFilter {
  app?: string;
  release?: string;
  service?: string;
}

/** Label selectors (`key=value`) that match own objects, narrowed by the filter. */
export function labelSelectors(instanceId: string, filter: LabelFilter = {}): string[] {
  const selectors = [`${LABELS.instance}=${instanceId}`];
  if (filter.app !== undefined) selectors.push(`${LABELS.app}=${filter.app}`);
  if (filter.release !== undefined) selectors.push(`${LABELS.release}=${filter.release}`);
  if (filter.service !== undefined) selectors.push(`${LABELS.service}=${filter.service}`);
  return selectors;
}

/** True when the labels belong to this installation and match every field of the filter. */
export function matchesFilter(
  labels: Labels | null | undefined,
  instanceId: string,
  filter: LabelFilter = {},
): boolean {
  if (!isOwned(labels, instanceId)) return false;
  if (filter.app !== undefined && labels?.[LABELS.app] !== filter.app) return false;
  if (filter.release !== undefined && labels?.[LABELS.release] !== filter.release) return false;
  if (filter.service !== undefined && labels?.[LABELS.service] !== filter.service) return false;
  return true;
}

export function labelOrNull(labels: Labels | null | undefined, key: string): string | null {
  return labels?.[key] ?? null;
}
