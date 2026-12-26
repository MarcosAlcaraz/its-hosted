import { z } from 'zod';

/** Token scopes. `deploy` includes `read`. There is no admin scope over HTTP. */
export const SCOPES = ['read', 'deploy'] as const;

export const ScopeSchema = z.enum(SCOPES);
export type Scope = z.infer<typeof ScopeSchema>;

const IMPLIED: Record<Scope, readonly Scope[]> = {
  read: ['read'],
  deploy: ['deploy', 'read'],
};

/** Whether a token with scope `granted` may call a route that needs `required`. */
export function scopeAllows(granted: Scope, required: Scope): boolean {
  return IMPLIED[granted].includes(required);
}
