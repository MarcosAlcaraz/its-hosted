import { PRODUCT_NAME } from '@its-hosted/contracts';

export function versionLine(version: string): string {
  return `${PRODUCT_NAME} ${version}`;
}
