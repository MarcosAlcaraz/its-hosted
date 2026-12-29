import type { Manifest } from '@its-hosted/contracts';
import type { ContainerEngine } from '../engine/engine.js';
import { isEngineError } from '../engine/errors.js';
import type { ServiceSpec } from '../engine/spec.js';
import { ApiError } from '../errors.js';
import { isRoutePath } from '../gateway/config.js';
import { hasTokenValue } from '../redact.js';
import type { ServiceConfig } from '../store/apps.js';

/** The container of one service, as the engine takes it. */
export function serviceSpec(
  app: string,
  release: string,
  service: ServiceConfig,
  image: string,
): ServiceSpec {
  return {
    app,
    release,
    service: service.name,
    image,
    env: service.env,
    resources: service.resources,
    ...(service.port === null ? {} : { port: service.port }),
  };
}

function invalid(message: string): ApiError {
  return new ApiError(400, 'invalid_manifest', message, 'Fix its-hosted.yaml and upload it again.');
}

function holdsToken(where: string): ApiError {
  return invalid(
    `${where} contains a client token or an owner session of It's Hosted. Remove it, and revoke the token or sign out.`,
  );
}

/**
 * Refuses client token and owner session values anywhere in the configuration that is kept: routes, paths, and names
 * and values of variables. It is public, and neither has a use in it.
 */
function refuseTokens(manifest: Manifest): void {
  const { env = {}, services } = manifest;
  const holds = (texts: readonly (string | undefined)[]): boolean =>
    texts.some((text) => text !== undefined && hasTokenValue(text));
  if (holds(Object.entries(env).flat())) {
    throw holdsToken('The env of the app');
  }
  for (const [name, service] of Object.entries(services)) {
    for (const field of ['route', 'health', 'path', 'dockerfile'] as const) {
      if (holds([service[field]])) throw holdsToken(`The ${field} of service ${name}`);
    }
    if (holds(Object.entries(service.env ?? {}).flat())) {
      throw holdsToken(`The env of service ${name}`);
    }
  }
}

/**
 * How the services of a manifest run, with the server's default limits filled in. Everything the engine and the
 * gateway would refuse later is refused here, before anything is built. The engine's own messages name declared fields
 * and never a value.
 */
export function planServices(manifest: Manifest, engine: ContainerEngine): ServiceConfig[] {
  refuseTokens(manifest);
  return Object.entries(manifest.services).map(([name, service]) => {
    for (const field of ['route', 'health'] as const) {
      const path = service[field];
      if (path !== undefined && !isRoutePath(path)) {
        throw invalid(
          `The ${field} of service ${name} must be a path such as "/api", without empty, "." or ".." parts and without a trailing slash.`,
        );
      }
    }
    const env = { ...manifest.env, ...service.env };
    const { port, resources } = service;
    try {
      const limits = engine.checkService({
        app: manifest.name,
        // Stand for the release and image, which do not exist yet.
        release: 'r1',
        service: name,
        image: 'pending',
        env,
        ...(port === undefined ? {} : { port }),
        ...(resources === undefined ? {} : { resources }),
      });
      return {
        name,
        port: port ?? null,
        route: service.route ?? null,
        health: service.health ?? null,
        resources: limits,
        env,
      };
    } catch (error) {
      if (isEngineError(error, 'limit_exceeded')) {
        throw new ApiError(400, 'limit_exceeded', error.message, error.hint);
      }
      if (isEngineError(error, 'invalid_spec')) throw invalid(`Service ${name}: ${error.message}`);
      throw error;
    }
  });
}

export function totalMemoryMiB(services: readonly ServiceConfig[]): number {
  return services.reduce((sum, service) => sum + service.resources.memoryMiB, 0);
}
