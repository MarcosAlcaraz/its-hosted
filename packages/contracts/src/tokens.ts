import { z } from 'zod';
import { TOKEN_NAME_PATTERN } from './limits.js';
import { ScopeSchema } from './scopes.js';

export const TOKEN_NAME_RULE =
  'use 1 to 63 lowercase letters, digits or hyphens, starting with a letter or digit';

export const TokenNameSchema = z.string().regex(TOKEN_NAME_PATTERN, { error: TOKEN_NAME_RULE });

/** A whole client token value. An owner session starts differently, so it never matches. */
export const TOKEN_VALUE_PATTERN = /^ih_[A-Za-z0-9_-]{43}$/;

/** A client token as the owner sees it. Its value is not part of it: it is shown once, when the token is created. */
export const ClientTokenSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  scope: ScopeSchema,
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type ClientToken = z.infer<typeof ClientTokenSchema>;
