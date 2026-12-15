// Nombre de la cookie de sesion de NextAuth. `auth.config.ts` usa el prefijo
// `__Secure-` cuando `NODE_ENV === "production"` (el sidecar de escritorio corre
// en production sobre http://127.0.0.1). `getToken()` de next-auth no conoce esa
// configuracion: deduce `secureCookie` de `NEXTAUTH_URL` (http en el sidecar) y
// buscaba `next-auth.session-token`, por lo que TODA llamada a /api/offline
// respondia 401 "sin sesion" aunque el login hubiera funcionado.
// Este modulo centraliza el nombre para que la ruta y la configuracion no se
// separen nunca.

/** Cookie con prefijo seguro: la que usa NextAuth en production. */
export const SECURE_SESSION_COOKIE_NAME = "__Secure-next-auth.session-token";

/** Cookie sin prefijo: la que usa NextAuth fuera de production. */
export const SESSION_COOKIE_NAME = "next-auth.session-token";

/** `true` si NextAuth configura la cookie como Secure (production). */
export function sessionUsesSecureCookie(nodeEnv: string | undefined): boolean {
  return nodeEnv === "production";
}

/** Nombre exacto de la cookie de sesion para ese entorno. */
export function sessionCookieName(nodeEnv: string | undefined): string {
  return sessionUsesSecureCookie(nodeEnv) ? SECURE_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}
