import test from "node:test";
import assert from "node:assert/strict";

import {
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  sessionCookieName,
  sessionUsesSecureCookie,
} from "./session-cookie.ts";
import { readFileSync } from "node:fs";

// La cookie que escribe auth.config.ts y la que lee /api/offline tienen que ser
// la misma en production (sidecar http) y fuera de production.

test("en production la cookie es la __Secure- y va marcada secure", () => {
  assert.equal(sessionUsesSecureCookie("production"), true);
  assert.equal(sessionCookieName("production"), SECURE_SESSION_COOKIE_NAME);
  assert.equal(sessionCookieName("production"), "__Secure-next-auth.session-token");
});

test("fuera de production la cookie es la plana", () => {
  assert.equal(sessionUsesSecureCookie("development"), false);
  assert.equal(sessionCookieName(undefined), SESSION_COOKIE_NAME);
  assert.equal(sessionCookieName("test"), "next-auth.session-token");
});

test("auth.config.ts y la ruta offline coinciden con el helper", () => {
  const auth = readFileSync(new URL("../../core/auth/auth.config.ts", import.meta.url), "utf8");
  const route = readFileSync(new URL("../../../app/api/offline/route.ts", import.meta.url), "utf8");
  assert.match(auth, /__Secure-next-auth\.session-token/);
  assert.match(auth, /useSecureCookies:\s*process\.env\.NODE_ENV === "production"/);
  assert.match(route, /cookieName:\s*sessionCookieName\(process\.env\.NODE_ENV\)/);
  assert.match(route, /secureCookie:\s*sessionUsesSecureCookie\(process\.env\.NODE_ENV\)/);
});
