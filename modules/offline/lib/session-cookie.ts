// Nombre de la cookie de sesion de NextAuth y si viaja como `Secure`.
//
// En la web (https) y en production la cookie es `__Secure-next-auth.session-token`.
// El sidecar de escritorio corre en production pero sirve por `http://127.0.0.1`:
// una cookie `Secure` la aceptan los WebView que tratan el loopback como origen
// seguro (Chromium/WebView2) pero NO WebKitGTK en Linux, donde el login quedaba
// sin cookie y toda llamada a /api/offline respondia 401 "sin sesion". En
// escritorio la cookie va sin Secure y con el nombre plano.
//
// Este modulo centraliza la regla para que auth.config.ts (quien la escribe) y
// app/api/offline/route.ts (quien la lee con getToken) no se separen nunca.

import { CAPABILITIES } from "./platform.ts";

/** Cookie con prefijo seguro: la que usa NextAuth en production web. */
export const SECURE_SESSION_COOKIE_NAME = "__Secure-next-auth.session-token";

/** Cookie sin prefijo: la que usa NextAuth fuera de production y en escritorio. */
export const SESSION_COOKIE_NAME = "next-auth.session-token";

/** `true` si NextAuth debe marcar la cookie como Secure (production web). */
export function sessionUsesSecureCookie(
  nodeEnv: string | undefined,
  offline: boolean = CAPABILITIES.offline,
): boolean {
  return nodeEnv === "production" && !offline;
}

/** Nombre exacto de la cookie de sesion para ese entorno y plataforma. */
export function sessionCookieName(
  nodeEnv: string | undefined,
  offline: boolean = CAPABILITIES.offline,
): string {
  return sessionUsesSecureCookie(nodeEnv, offline)
    ? SECURE_SESSION_COOKIE_NAME
    : SESSION_COOKIE_NAME;
}
