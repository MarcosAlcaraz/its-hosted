import { Readable } from 'node:stream';
import { SOURCE_MEDIA_TYPE, type SourceUploaded } from '@its-hosted/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteModule } from '../app.js';
import { ApiError } from '../errors.js';
import { SourceError } from './extract.js';
import { SourcesStoppingError, type SourceService } from './service.js';

const HINTS: Record<SourceError['code'], string> = {
  invalid_archive:
    'Send a gzip-compressed tar with only regular files and folders, as the its-hosted packer makes it.',
  source_too_large:
    'Leave build output and dependencies out with .gitignore or .dockerignore, or ask the server admin to raise the limit.',
};

function toApiError(error: unknown): unknown {
  if (error instanceof SourceError) {
    const status = error.code === 'source_too_large' ? 413 : 400;
    return new ApiError(status, error.code, error.message, HINTS[error.code]);
  }
  if (error instanceof SourcesStoppingError) {
    return new ApiError(
      503,
      'interrupted',
      'The server is stopping. Upload again once it is back.',
    );
  }
  return error;
}

function ignore(): void {}

/**
 * Called when an upload is refused before its body was read to the end. The request stream is
 * still open, so the answer can be sent on its connection; that connection is then closed instead
 * of reused, because the rest of the body would be read as the next request. Until then the rest
 * is read and dropped, so the client is not blocked and closing does not reset the connection
 * with unread data, which could lose the answer.
 */
function refuseRest(body: Readable, reply: FastifyReply): void {
  if (body.readableEnded) return;
  reply.header('connection', 'close');
  body.on('error', ignore);
  body.resume();
}

/**
 * `POST /v1/sources`: streams a gzip-compressed tar to disk, checking it on the way, and answers
 * `201` with the new source. The body is never buffered whole and never recorded.
 */
export function sourceRoutes(service: SourceService): RouteModule {
  // The audit target: the new source's id, known only once it is stored.
  const created = new WeakMap<FastifyRequest, string>();

  return (v1) => {
    // Its own scope, so the stream parser applies to this route only.
    void v1.register(async (scope) => {
      scope.addContentTypeParser(SOURCE_MEDIA_TYPE, (_request, payload, done) => {
        done(null, payload);
      });

      scope.post(
        '/sources',
        {
          config: {
            scope: 'deploy',
            action: 'source.upload',
            target: (request) => created.get(request) ?? 'sources',
          },
        },
        async (request, reply): Promise<SourceUploaded> => {
          const body: unknown = request.body;
          if (!(body instanceof Readable)) {
            throw new ApiError(
              415,
              'unsupported_media_type',
              `The body must be ${SOURCE_MEDIA_TYPE}.`,
              `Send the archive with "Content-Type: ${SOURCE_MEDIA_TYPE}".`,
            );
          }
          let received;
          try {
            const declared = Number(request.headers['content-length']);
            if (Number.isFinite(declared) && declared > service.limits.maxUploadBytes) {
              throw new SourceError(
                'source_too_large',
                `The upload is larger than ${service.limits.maxUploadBytes} bytes.`,
              );
            }
            received = await service.receive(body);
          } catch (error) {
            refuseRest(body, reply);
            throw toApiError(error);
          }
          created.set(request, received.id);
          try {
            const source = reply
              .code(201)
              .audited(() => service.commit(received, request.auth?.tokenName ?? null));
            return { source };
          } catch (error) {
            created.delete(request);
            await service.discard(received);
            throw toApiError(error);
          }
        },
      );
    });
  };
}
