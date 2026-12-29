import type { ServerStatus } from '@its-hosted/contracts';
import type { RouteModule } from '../app.js';
import type { Clock } from '../clock.js';
import type { SystemInfo } from '../system.js';

export interface StatusSource {
  clock: Clock;
  system: SystemInfo;
  version: string;
  startedAt: Date;
}

/** Only values about this installation, nothing about other software. */
export function serverStatus({ clock, system, version, startedAt }: StatusSource): ServerStatus {
  const uptimeMs = clock.now().getTime() - startedAt.getTime();
  return {
    version,
    uptimeSeconds: Math.max(0, Math.floor(uptimeMs / 1000)),
    memory: system.memory(),
    disk: system.disk(),
  };
}

/** `GET /v1/server` */
export const serverRoutes: RouteModule = (v1, context) => {
  v1.get('/server', { config: { scope: 'read' } }, () => serverStatus(context));
};
