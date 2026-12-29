/* Rules that the panel also shows while someone types. No imports, so the panel does not load zod for them. */

/** Length of the owner's password, in characters. */
export const OWNER_PASSWORD_MIN = 12;
export const OWNER_PASSWORD_MAX = 128;

export const TOKEN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
