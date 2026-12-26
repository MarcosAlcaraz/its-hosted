import type { GatewaySettings } from '../../src/gateway/config.js';

export const INSTANCE = '0123456789abcdef';
/** Id of a release network. */
export const NETWORK = 'a'.repeat(64);

export const SETTINGS: GatewaySettings = {
  adminSocket: '/run/its-hosted-gateway/admin.sock',
  edgeAddress: '10.237.10.2',
  controlAddress: '10.237.11.2',
  probePort: 8480,
  privateBind: '127.0.0.1',
  edgeSubnet: '10.237.10.0/24',
};
