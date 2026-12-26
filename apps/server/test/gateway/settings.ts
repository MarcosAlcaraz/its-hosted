import type { GatewaySettings } from '../../src/gateway/config.js';

export const INSTANCE = '0123456789abcdef';

export const SETTINGS: GatewaySettings = {
  adminSocket: '/run/its-hosted-gateway/admin.sock',
  edgeAddress: '10.237.10.2',
  controlAddress: '10.237.11.2',
  probePort: 8480,
};
