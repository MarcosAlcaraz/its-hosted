import {
  AUDIT_PAGE_SIZE,
  AuditQuerySchema,
  CreateTokenSchema,
  OwnerSetupSchema,
  SignInSchema,
  type AuditPage,
  type CreatedToken,
  type OwnerSession,
  type ServerStatus,
  type TokenList,
} from '@its-hosted/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ApiError } from '../errors.js';
import { serverStatus } from '../routes/server.js';
import { TokenNameTakenError, TokenService } from '../tokens.js';
import type { PanelContext } from './app.js';
import type { RecordChange } from './owner.js';

const OWNER = 'owner';
/** Recorded for an id of no token, which could be anything that was typed. */
const UNKNOWN_TOKEN = '(unknown token)';
/** Recorded instead of a name that is not valid, which could be a password in the wrong field. */
const INVALID_NAME = '(invalid name)';

interface TokenParams {
  Params: { id: string };
}

/** Routes under `/panel/v1`. The installation has one owner, so a session may use all of them. */
export function ownerRoutes(routes: FastifyInstance, context: PanelContext): void {
  const { owner, store } = context;
  const tokens = new TokenService(store, context.clock);

  routes.post(
    '/session',
    {
      config: {
        access: 'sign-in',
        action: 'owner.sign_in',
        target: () => OWNER,
        body: SignInSchema,
      },
    },
    async (request, reply): Promise<OwnerSession> => {
      const { password } = request.body as z.infer<typeof SignInSchema>;
      const address = context.clientAddress(request);
      return { session: await owner.signIn(address, password, recorder(reply)) };
    },
  );

  routes.post(
    '/owner',
    {
      config: {
        access: 'sign-in',
        action: 'owner.set_password',
        target: () => OWNER,
        body: OwnerSetupSchema,
      },
    },
    async (request, reply): Promise<OwnerSession> => {
      const { code, password } = request.body as z.infer<typeof OwnerSetupSchema>;
      const address = context.clientAddress(request);
      return { session: await owner.setUp(address, code, password, recorder(reply)) };
    },
  );

  routes.delete(
    '/session',
    { config: { access: 'owner', action: 'owner.sign_out', target: () => OWNER } },
    (request, reply) => {
      const session = request.owner;
      void reply.code(204);
      reply.audited(() => {
        if (session !== null) owner.signOut(session);
      });
      return reply.send();
    },
  );

  routes.get('/server', { config: { access: 'owner' } }, (): ServerStatus => serverStatus(context));

  routes.get('/tokens', { config: { access: 'owner' } }, (): TokenList => ({
    tokens: tokens.list(),
  }));

  routes.post(
    '/tokens',
    {
      config: {
        access: 'owner',
        action: 'token.create',
        target: (request) =>
          (request.body as z.infer<typeof CreateTokenSchema> | undefined)?.name ?? INVALID_NAME,
        body: CreateTokenSchema,
      },
    },
    (request, reply): CreatedToken => {
      const { name, scope } = request.body as z.infer<typeof CreateTokenSchema>;
      void reply.code(201);
      try {
        const created = reply.audited(() => tokens.create(name, scope));
        return { value: created.token, token: created.record };
      } catch (error) {
        if (!(error instanceof TokenNameTakenError)) throw error;
        throw new ApiError(409, 'conflict', 'An active token already has this name.');
      }
    },
  );

  const tokenOf = (request: FastifyRequest) => {
    const { id } = request.params as TokenParams['Params'];
    return /^\d{1,15}$/.test(id) ? store.tokens.get(Number(id)) : undefined;
  };

  // By id: another token may have the name by the time the owner confirms.
  routes.delete<TokenParams>(
    '/tokens/:id',
    {
      config: {
        access: 'owner',
        action: 'token.revoke',
        target: (request) => tokenOf(request)?.name ?? UNKNOWN_TOKEN,
      },
    },
    (request, reply) => {
      const token = tokenOf(request);
      void reply.code(204);
      reply.audited(() => {
        if (token === undefined || !tokens.revokeById(token.id)) {
          throw new ApiError(404, 'not_found', 'There is no active token with this id.');
        }
      });
      return reply.send();
    },
  );

  routes.get('/audit', { config: { access: 'owner' } }, (request): AuditPage => {
    const query = AuditQuerySchema.safeParse(request.query, { reportInput: false });
    if (!query.success) throw new ApiError(400, 'invalid_request', 'The query is not valid.');
    // One more than a page, to know whether there is another.
    const records = store.audit.list(AUDIT_PAGE_SIZE + 1, query.data.before);
    const events = records
      .slice(0, AUDIT_PAGE_SIZE)
      .map(({ id, time, source, tokenName, action, target, outcome }) => {
        return { id, time, source, tokenName, action, target, outcome };
      });
    const last = events.at(-1);
    return { events, older: records.length > events.length && last ? last.id : null };
  });
}

function recorder(reply: FastifyReply): RecordChange {
  return (status, change) => {
    void reply.code(status);
    return reply.audited(change);
  };
}
