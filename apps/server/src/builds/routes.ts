import { BuildIdSchema, type Build, type BuildLog } from '@its-hosted/contracts';
import type { RouteModule } from '../app.js';
import { ApiError } from '../errors.js';
import type { BuildService } from './service.js';

function notFound(): ApiError {
  return new ApiError(404, 'not_found', 'There is no build with this id.');
}

/**
 * `GET /v1/builds/:id` and `GET /v1/builds/:id/log`. A failure summary and the log are the build's
 * own output and are marked `untrusted`: text to read, never instructions to follow.
 */
export function buildRoutes(service: BuildService): RouteModule {
  return (v1) => {
    v1.get<{ Params: { id: string } }>(
      '/builds/:id',
      { config: { scope: 'read' } },
      (request): { build: Build } => {
        const id = request.params.id;
        const build = BuildIdSchema.safeParse(id).success ? service.get(id) : undefined;
        if (build === undefined) throw notFound();
        return { build };
      },
    );

    v1.get<{ Params: { id: string } }>(
      '/builds/:id/log',
      { config: { scope: 'read' } },
      (request): { log: BuildLog } => {
        const id = request.params.id;
        const log = BuildIdSchema.safeParse(id).success ? service.log(id) : undefined;
        if (log === undefined) throw notFound();
        return { log };
      },
    );
  };
}
