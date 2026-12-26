import {
  AppLogsQuerySchema,
  DeployRequestSchema,
  NameSchema,
  RollbackRequestSchema,
  type AppLogs,
  type AppStatus,
  type AppSummary,
  type DeployRequest,
  type OperationAccepted,
  type RollbackRequest,
} from '@its-hosted/contracts';
import type { FastifyRequest } from 'fastify';
import type { RouteModule } from '../app.js';
import type { BuildService } from '../builds/service.js';
import { ApiError } from '../errors.js';
import { describeIssue } from '../redact.js';
import { toBuildApiError, type AppService } from './service.js';

/** Recorded instead of a name that is not valid, which could be anything the client typed. */
const INVALID_NAME = '(invalid app name)';

interface AppParams {
  Params: { app: string };
}

/** The app in the path. A name no app can have is refused without repeating it. */
function appOf(request: FastifyRequest): string {
  const name = NameSchema.safeParse((request.params as AppParams['Params']).app);
  if (!name.success) throw new ApiError(404, 'not_found', 'There is no app with this name.');
  return name.data;
}

function target(request: FastifyRequest): string {
  const name = NameSchema.safeParse((request.params as AppParams['Params']).app);
  return name.success ? name.data : INVALID_NAME;
}

function createdBy(request: FastifyRequest): string | null {
  return request.auth?.tokenName ?? null;
}

/**
 * Routes under `/v1/apps`. Every change answers `202` with an operation, stored with its audit record. There is no
 * route to delete an app: that is only possible with the admin CLI.
 */
export function appRoutes(apps: AppService, builds: BuildService): RouteModule {
  return (v1) => {
    v1.get('/apps', { config: { scope: 'read' } }, (): { apps: AppSummary[] } => ({
      apps: apps.list(),
    }));

    v1.get<AppParams>(
      '/apps/:app',
      { config: { scope: 'read' } },
      async (request): Promise<{ app: AppStatus }> => ({ app: await apps.status(appOf(request)) }),
    );

    v1.get<AppParams>(
      '/apps/:app/logs',
      { config: { scope: 'read' } },
      async (request): Promise<{ logs: AppLogs }> => {
        const app = appOf(request);
        const query = AppLogsQuerySchema.safeParse(request.query, { reportInput: false });
        if (!query.success) {
          const details = query.error.issues
            .map((issue) => describeIssue(AppLogsQuerySchema, issue))
            .join('; ');
          throw new ApiError(400, 'invalid_request', 'The query is not valid.', details);
        }
        const { lines, service } = query.data;
        return { logs: await apps.logs(app, { lines, ...(service ? { service } : {}) }) };
      },
    );

    v1.post<AppParams>(
      '/apps/:app/deploy',
      { config: { scope: 'deploy', action: 'app.deploy', target, body: DeployRequestSchema } },
      async (request, reply): Promise<OperationAccepted> => {
        const app = appOf(request);
        const { sourceId } = request.body as DeployRequest;
        // A source never changes, so the manifest read here is the one that is built.
        const manifest = await builds.readManifest(sourceId).catch((error: unknown) => {
          throw toBuildApiError(error);
        });
        const operation = reply
          .code(202)
          .audited(() => apps.deploy({ app, sourceId, manifest, createdBy: createdBy(request) }));
        return { operation };
      },
    );

    v1.post<AppParams>(
      '/apps/:app/rollback',
      { config: { scope: 'deploy', action: 'app.rollback', target, body: RollbackRequestSchema } },
      (request, reply): OperationAccepted => {
        const app = appOf(request);
        const { release } = request.body as RollbackRequest;
        const operation = reply
          .code(202)
          .audited(() => apps.rollback({ app, release, createdBy: createdBy(request) }));
        return { operation };
      },
    );

    v1.post<AppParams>(
      '/apps/:app/stop',
      { config: { scope: 'deploy', action: 'app.stop', target } },
      (request, reply): OperationAccepted => {
        const app = appOf(request);
        const operation = reply.code(202).audited(() => apps.stopApp(app, createdBy(request)));
        return { operation };
      },
    );

    v1.post<AppParams>(
      '/apps/:app/start',
      { config: { scope: 'deploy', action: 'app.start', target } },
      (request, reply): OperationAccepted => {
        const app = appOf(request);
        const operation = reply.code(202).audited(() => apps.startApp(app, createdBy(request)));
        return { operation };
      },
    );
  };
}
