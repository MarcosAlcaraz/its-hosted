import { z } from 'zod';
import { OWNER_PASSWORD_MAX, OWNER_PASSWORD_MIN } from './limits.js';
import { ScopeSchema } from './scopes.js';
import { secret } from './secret.js';
import { ClientTokenSchema, TokenNameSchema } from './tokens.js';

/* The routes of the owner, under `/panel/v1` on the panel's own listener. Client tokens are not accepted there. */

/** The same text typed on another keyboard can have another form, so passwords are compared in one form. */
const typedPassword = z.string().max(4 * OWNER_PASSWORD_MAX);

/** A new password. Its length is counted in characters, not in the units JavaScript stores them in. */
export const NewPasswordSchema = secret(
  typedPassword
    .transform((value) => value.normalize('NFC'))
    .refine(
      (value) => {
        const { length } = [...value];
        return length >= OWNER_PASSWORD_MIN && length <= OWNER_PASSWORD_MAX;
      },
      { error: `use ${OWNER_PASSWORD_MIN} to ${OWNER_PASSWORD_MAX} characters` },
    ),
);

/** `POST /panel/v1/session` */
export const SignInSchema = z.object({
  password: secret(typedPassword.transform((value) => value.normalize('NFC'))),
});

/** `POST /panel/v1/owner`: sets the password with a code from `its-hosted-admin owner setup`, and signs in. */
export const OwnerSetupSchema = z.object({
  code: secret(z.string().min(1).max(100)),
  password: NewPasswordSchema,
});

/** Answer to both. The value is sent back in the `Authorization` header, never in a cookie. */
export const OwnerSessionSchema = z.object({ session: z.string() });
export type OwnerSession = z.infer<typeof OwnerSessionSchema>;

/** `POST /panel/v1/tokens` */
export const CreateTokenSchema = z.object({ name: TokenNameSchema, scope: ScopeSchema });
export type CreateToken = z.infer<typeof CreateTokenSchema>;

/** Its answer: the only time that the value is sent. */
export const CreatedTokenSchema = z.object({ value: z.string(), token: ClientTokenSchema });
export type CreatedToken = z.infer<typeof CreatedTokenSchema>;

/** `GET /panel/v1/tokens` */
export const TokenListSchema = z.object({ tokens: z.array(ClientTokenSchema) });
export type TokenList = z.infer<typeof TokenListSchema>;

export const AUDIT_SOURCES = ['api', 'cli', 'panel'] as const;
export const AUDIT_OUTCOMES = ['succeeded', 'accepted', 'denied', 'failed'] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export const AuditEventSchema = z.object({
  id: z.number().int().positive(),
  time: z.iso.datetime(),
  source: z.enum(AUDIT_SOURCES),
  tokenName: z.string().nullable(),
  action: z.string(),
  target: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AUDIT_PAGE_SIZE = 50;

/** `GET /panel/v1/audit?before=<id>`: newest first. */
export const AuditQuerySchema = z.object({
  before: z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number)
    .optional(),
});

/** `older` is the `before` of the next page, or `null` on the last one. */
export const AuditPageSchema = z.object({
  events: z.array(AuditEventSchema),
  older: z.number().int().positive().nullable(),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;
