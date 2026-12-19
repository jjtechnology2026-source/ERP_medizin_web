import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { LOGIN_AGENT_URL, loginRequest } from "../../auth/api/login-request.ts";
import { decideRoute } from "./gate.ts";

// El login del POS tiene que viajar por el mismo puerto offline-aware que el
// resto del cliente (`/api/offline` en escritorio, `/api/proxy` en web). Con la
// base hardcodeada, en escritorio el login se quedaba sin el shell y sin la
// clasificacion de "necesita internet" (casos A1 y A2).

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

test("el login usa /api/offline en escritorio y /api/proxy en web (byte-identico)", () => {
  const credenciales = { username: "agente", password: "secreta" };
  const cuando = "2026-01-01T09:00:00.000Z";

  const escritorio = loginRequest({ offline: true }, credenciales, cuando);
  const web = loginRequest({ offline: false }, credenciales, cuando);

  assert.equal(LOGIN_AGENT_URL, "/login_agent");
  assert.deepEqual(escritorio, {
    baseUrl: "/api/offline",
    body: {
      url: "/login_agent",
      method: "POST",
      data: { user: "agente", password: "secreta", lastLogin: cuando },
    },
  });
  assert.deepEqual(web, { ...escritorio, baseUrl: "/api/proxy" });
});

test("el servicio de login no hardcodea /api/proxy y usa el puerto offline-aware", () => {
  const fuente = leer("../../auth/api/auth.services.ts");

  assert.doesNotMatch(fuente, /axios\.post\(\s*["']\/api\/proxy["']/);
  assert.match(fuente, /loginRequest/);
  assert.match(fuente, /CAPABILITIES/);
});

// Sin red, `/login_agent` no tiene handler local: el sidecar responde 503
// NEEDS_INTERNET y el login lo clasifica como bloqueo de turno (A1).
test("offline /login_agent no tiene handler local: el sidecar responde NEEDS_INTERNET", () => {
  assert.equal(
    decideRoute({ offlineEnabled: true, online: true, method: "POST", path: "/login_agent" }),
    "backend",
  );
  assert.equal(
    decideRoute({ offlineEnabled: true, online: false, method: "POST", path: "/login_agent" }),
    "unsupported",
  );
  assert.equal(
    decideRoute({ offlineEnabled: false, online: false, method: "POST", path: "/login_agent" }),
    "backend",
  );
});
