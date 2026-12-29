import {
  OWNER_PASSWORD_MAX,
  OWNER_PASSWORD_MIN,
  type AuditOutcome,
  type AuditSource,
  type Scope,
} from '@its-hosted/contracts';

export const LANGUAGES = { en: 'English', es: 'Español' } as const;
export type Language = keyof typeof LANGUAGES;

const SETUP_COMMAND = 'its-hosted-admin owner setup';

/** Every text of the panel. A dictionary that misses one does not compile. */
export interface Texts {
  language: string;
  close: string;
  loading: string;
  retry: string;
  refresh: string;
  cancel: string;
  password: string;
  signIn: string;
  signOut: string;
  goToSetup: string;
  goToSignIn: string;
  setupTitle: string;
  setupHelp: string;
  code: string;
  newPassword: string;
  repeatPassword: string;
  passwordRule: string;
  setPassword: string;
  passwordsDiffer: string;
  wrongPassword: string;
  wrongCode: string;
  sessionEnded: string;
  waitSeconds: (seconds: number) => string;
  waitMinutes: (minutes: number) => string;
  waitHelp: string;
  failed: string;
  unreachable: string;
  sections: string;
  server: string;
  version: string;
  uptime: string;
  days: (count: number) => string;
  hours: (count: number) => string;
  minutes: (count: number) => string;
  memory: string;
  disk: string;
  freeOf: (free: string, total: string) => string;
  tokens: string;
  tokensHelp: string;
  noTokens: string;
  newToken: string;
  name: string;
  nameRule: string;
  nameTaken: string;
  access: string;
  scopes: Record<Scope, string>;
  createToken: string;
  tokenCreated: (name: string) => string;
  tokenValue: string;
  tokenOnce: string;
  created: string;
  lastUsed: string;
  never: string;
  state: string;
  active: string;
  revoked: string;
  revoke: string;
  revokeNamed: (name: string) => string;
  revokeQuestion: (name: string) => string;
  alreadyRevoked: string;
  audit: string;
  auditHelp: string;
  noEvents: string;
  time: string;
  who: string;
  action: string;
  target: string;
  outcome: string;
  sources: Record<Exclude<AuditSource, 'api'>, string>;
  unknownClient: string;
  outcomes: Record<AuditOutcome, string>;
  newer: string;
  older: string;
}

const en: Texts = {
  language: 'Language',
  close: 'I have stored it',
  loading: 'Loading…',
  retry: 'Try again',
  refresh: 'Refresh',
  cancel: 'Cancel',
  password: 'Password',
  signIn: 'Sign in',
  signOut: 'Sign out',
  goToSetup: 'First time here, or forgot the password?',
  goToSignIn: 'Back to sign-in',
  setupTitle: 'Set the password',
  setupHelp: `On the server, run “${SETUP_COMMAND}” and enter the code it prints. It works once, for 15 minutes. Setting a password signs out every other session.`,
  code: 'Setup code',
  newPassword: 'New password',
  repeatPassword: 'Repeat the password',
  passwordRule: `${OWNER_PASSWORD_MIN} to ${OWNER_PASSWORD_MAX} characters. A few random words are easy to remember.`,
  setPassword: 'Set password and sign in',
  passwordsDiffer: 'The two passwords are not the same.',
  wrongPassword: 'The password is not correct.',
  wrongCode: 'The code is wrong, was used already or is older than 15 minutes.',
  sessionEnded: 'Your session has ended. Sign in again.',
  waitSeconds: (seconds) =>
    seconds === 1
      ? 'Too many attempts. Wait 1 second.'
      : `Too many attempts. Wait ${seconds} seconds.`,
  waitMinutes: (minutes) => `Too many attempts. Wait ${minutes} minutes.`,
  waitHelp: `If this was not you, or you cannot wait, run “${SETUP_COMMAND}” on the server.`,
  failed: 'The server could not do it. Try again, and look at its log if it happens again.',
  unreachable: 'The server does not answer. Check the connection and try again.',
  sections: 'Sections',
  server: 'Server',
  version: 'Version',
  uptime: 'Running for',
  days: (count) => (count === 1 ? '1 day' : `${count} days`),
  hours: (count) => (count === 1 ? '1 hour' : `${count} hours`),
  minutes: (count) => (count === 1 ? '1 minute' : `${count} minutes`),
  memory: 'Memory',
  disk: 'Disk',
  freeOf: (free, total) => `${free} free of ${total}`,
  tokens: 'Tokens',
  tokensHelp:
    'Each agent or computer uses its own token to reach this server. A token never opens the panel.',
  noTokens: 'There are no tokens yet.',
  newToken: 'New token',
  name: 'Name',
  nameRule: '1 to 63 lowercase letters, digits or hyphens, starting with a letter or digit.',
  nameTaken: 'An active token already has this name.',
  access: 'Access',
  scopes: { read: 'Read only', deploy: 'Read and deploy' },
  createToken: 'Create token',
  tokenCreated: (name) => `Token “${name}” created`,
  tokenValue: 'Token value',
  tokenOnce: 'Copy it now. It is not shown again.',
  created: 'Created',
  lastUsed: 'Last used',
  never: 'Never',
  state: 'State',
  active: 'Active',
  revoked: 'Revoked',
  revoke: 'Revoke',
  revokeNamed: (name) => `Revoke ${name}`,
  revokeQuestion: (name) => `Revoke “${name}”? What uses it loses access at once.`,
  alreadyRevoked: 'This token was already revoked.',
  audit: 'Audit log',
  auditHelp: 'Every change and every refused attempt, newest first.',
  noEvents: 'Nothing is recorded yet.',
  time: 'Time',
  who: 'Who',
  action: 'Action',
  target: 'Target',
  outcome: 'Outcome',
  sources: { cli: 'Admin command', panel: 'Panel' },
  unknownClient: 'Client without a valid token',
  outcomes: { succeeded: 'Done', accepted: 'Accepted', denied: 'Refused', failed: 'Failed' },
  newer: 'Newer',
  older: 'Older',
};

const es: Texts = {
  language: 'Idioma',
  close: 'Ya lo he guardado',
  loading: 'Cargando…',
  retry: 'Reintentar',
  refresh: 'Actualizar',
  cancel: 'Cancelar',
  password: 'Contraseña',
  signIn: 'Entrar',
  signOut: 'Salir',
  goToSetup: '¿Es la primera vez, o has olvidado la contraseña?',
  goToSignIn: 'Volver a la entrada',
  setupTitle: 'Definir la contraseña',
  setupHelp: `En el servidor, ejecuta «${SETUP_COMMAND}» y escribe el código que muestra. Sirve una vez, durante 15 minutos. Definir una contraseña cierra todas las demás sesiones.`,
  code: 'Código de configuración',
  newPassword: 'Contraseña nueva',
  repeatPassword: 'Repite la contraseña',
  passwordRule: `De ${OWNER_PASSWORD_MIN} a ${OWNER_PASSWORD_MAX} caracteres. Unas cuantas palabras al azar son fáciles de recordar.`,
  setPassword: 'Definir contraseña y entrar',
  passwordsDiffer: 'Las dos contraseñas no son iguales.',
  wrongPassword: 'La contraseña no es correcta.',
  wrongCode: 'El código es incorrecto, ya se usó o tiene más de 15 minutos.',
  sessionEnded: 'Tu sesión ha terminado. Vuelve a entrar.',
  waitSeconds: (seconds) =>
    seconds === 1
      ? 'Demasiados intentos. Espera 1 segundo.'
      : `Demasiados intentos. Espera ${seconds} segundos.`,
  waitMinutes: (minutes) => `Demasiados intentos. Espera ${minutes} minutos.`,
  waitHelp: `Si no has sido tú, o no puedes esperar, ejecuta «${SETUP_COMMAND}» en el servidor.`,
  failed: 'El servidor no ha podido hacerlo. Reinténtalo y, si vuelve a pasar, mira su registro.',
  unreachable: 'El servidor no responde. Comprueba la conexión y reinténtalo.',
  sections: 'Secciones',
  server: 'Servidor',
  version: 'Versión',
  uptime: 'En marcha desde hace',
  days: (count) => (count === 1 ? '1 día' : `${count} días`),
  hours: (count) => (count === 1 ? '1 hora' : `${count} horas`),
  minutes: (count) => (count === 1 ? '1 minuto' : `${count} minutos`),
  memory: 'Memoria',
  disk: 'Disco',
  freeOf: (free, total) => `${free} libres de ${total}`,
  tokens: 'Tokens',
  tokensHelp:
    'Cada agente u ordenador usa su propio token para llegar a este servidor. Un token nunca abre el panel.',
  noTokens: 'Todavía no hay tokens.',
  newToken: 'Token nuevo',
  name: 'Nombre',
  nameRule:
    'De 1 a 63 letras minúsculas sin acento, cifras o guiones, y la primera una letra o cifra.',
  nameTaken: 'Ya hay un token activo con este nombre.',
  access: 'Acceso',
  scopes: { read: 'Solo lectura', deploy: 'Lectura y despliegue' },
  createToken: 'Crear token',
  tokenCreated: (name) => `Token «${name}» creado`,
  tokenValue: 'Valor del token',
  tokenOnce: 'Cópialo ahora. No se vuelve a mostrar.',
  created: 'Creado',
  lastUsed: 'Último uso',
  never: 'Nunca',
  state: 'Estado',
  active: 'Activo',
  revoked: 'Revocado',
  revoke: 'Revocar',
  revokeNamed: (name) => `Revocar ${name}`,
  revokeQuestion: (name) => `¿Revocar «${name}»? Lo que lo usa pierde el acceso al momento.`,
  alreadyRevoked: 'Este token ya estaba revocado.',
  audit: 'Registro de auditoría',
  auditHelp: 'Cada cambio y cada intento rechazado, del más reciente al más antiguo.',
  noEvents: 'Todavía no hay nada registrado.',
  time: 'Hora',
  who: 'Quién',
  action: 'Acción',
  target: 'Objetivo',
  outcome: 'Resultado',
  sources: { cli: 'Comando de administración', panel: 'Panel' },
  unknownClient: 'Cliente sin un token válido',
  outcomes: { succeeded: 'Hecho', accepted: 'Aceptado', denied: 'Rechazado', failed: 'Fallido' },
  newer: 'Más recientes',
  older: 'Más antiguos',
};

export const TEXTS: Readonly<Record<Language, Texts>> = { en, es };

export function isLanguage(value: string | null): value is Language {
  return value === 'en' || value === 'es';
}

/** The first language of the browser that the panel has. */
export function preferredLanguage(languages: readonly string[]): Language {
  for (const tag of languages) {
    const language = tag.toLowerCase().split('-')[0] ?? '';
    if (isLanguage(language)) return language;
  }
  return 'en';
}
