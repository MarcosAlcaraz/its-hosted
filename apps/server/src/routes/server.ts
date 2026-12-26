import type { ServerStatus } from '@its-hosted/contracts';
import type { RouteModule } from '../app.js';

/** `GET /v1/server`: only values about this installation, nothing about other software. */
export const serverRoutes: RouteModule = (v1, context) => {
  v1.get('/server', { config: { scope: 'read' } }, (): ServerStatus => {
    const uptimeMs = context.clock.now().getTime() - context.startedAt.getTime();
    return {
      version: context.version,
      uptimeSeconds: Math.max(0, Math.floor(uptimeMs / 1000)),
      memory: context.system.memory(),
      disk: context.system.disk(),
    };
  });
};
