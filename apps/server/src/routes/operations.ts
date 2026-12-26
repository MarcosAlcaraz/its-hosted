import { OperationIdSchema, type Operation } from '@its-hosted/contracts';
import type { RouteModule } from '../app.js';
import { ApiError } from '../errors.js';

export const operationRoutes: RouteModule = (v1, context) => {
  v1.get<{ Params: { id: string } }>(
    '/operations/:id',
    { config: { scope: 'read' } },
    (request): { operation: Operation } => {
      const id = request.params.id;
      const operation = OperationIdSchema.safeParse(id).success
        ? context.operations.get(id)
        : undefined;
      if (operation === undefined) {
        throw new ApiError(404, 'not_found', 'There is no operation with this id.');
      }
      return { operation };
    },
  );
};
