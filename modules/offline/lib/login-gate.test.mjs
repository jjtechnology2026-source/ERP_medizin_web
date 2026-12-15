import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LOGIN_NEEDS_INTERNET_CODE,
  LOGIN_NEEDS_INTERNET_TITLE,
  classifyLoginFailure,
  isNetworkFailure,
} from "./login-gate.ts";

// Caso A1 de `odd/tasks/pos-offline-desktop.md`: primer arranque sin internet,
// nunca hubo login. En el build de escritorio el login no puede mostrar el error
// crudo de axios: tiene que decir explicitamente que se necesita internet para
// iniciar el turno (y por que). En la web el comportamiento no cambia (S9/G1) y
// el caso A2 (se cae la red durante el login) conserva su error explicito sin
// sesion a medias.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

function errorDeRed() {
  const error = new Error("Network Error");
  error.code = "ERR_NETWORK";
  error.isAxiosError = true;
  return error;
}

test("en escritorio, un fallo de red al iniciar sesion es un bloqueo explicito de internet (A1)", () => {
  assert.equal(isNetworkFailure(errorDeRed()), true);

  const res = classifyLoginFailure(errorDeRed(), { offlineEnabled: true });

  assert.equal(res.kind, "needs-internet");
  assert.equal(res.code, LOGIN_NEEDS_INTERNET_CODE);
  assert.equal(res.block?.code, LOGIN_NEEDS_INTERNET_CODE);
  assert.equal(res.block?.title, LOGIN_NEEDS_INTERNET_TITLE);
  assert.match(res.block?.title ?? "", /internet/i);
  assert.match(res.block?.title ?? "", /iniciar el turno/i);
  assert.match(res.message, /internet/i);
  assert.match(res.message, /iniciar el turno/i);
  assert.match(res.message, /productos/i);
  assert.match(res.message, /agente/i);
});

test("el timeout del login en escritorio tambien es bloqueo de internet (A1)", () => {
  const timeout = new Error("Tiempo de espera agotado al conectar. Reintentá.");

  assert.equal(isNetworkFailure(timeout), true);
  const res = classifyLoginFailure(timeout, { offlineEnabled: true });

  assert.equal(res.kind, "needs-internet");
  assert.equal(res.code, LOGIN_NEEDS_INTERNET_CODE);
});

test("en la web un fallo de red conserva el error explicito y no muestra bloqueo de escritorio (A1, S9/G1)", () => {
  const res = classifyLoginFailure(errorDeRed(), { offlineEnabled: false });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.match(res.message, /conexión|conexion|red/i);
  assert.doesNotMatch(res.message, /iniciar el turno/i);
});

test("credenciales invalidas conservan el error explicito del backend (A2)", () => {
  const res = classifyLoginFailure(new Error("Credenciales inválidas"), {
    offlineEnabled: true,
  });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.equal(res.message, "Credenciales inválidas");
});

test("una respuesta HTTP del backend con mensaje se propaga tal cual (A2)", () => {
  const error = new Error("Request failed with status code 401");
  error.isAxiosError = true;
  error.response = { status: 401, data: { message: "Usuario o contraseña incorrectos" } };

  assert.equal(isNetworkFailure(error), false);

  const res = classifyLoginFailure(error, { offlineEnabled: true });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.equal(res.message, "Usuario o contraseña incorrectos");
});

test("sin sesion a medias: el fallo de red nunca devuelve una sesion ni credenciales (A1, A2)", () => {
  const res = classifyLoginFailure(errorDeRed(), { offlineEnabled: true });

  assert.equal("session" in res, false);
  assert.equal("user" in res, false);
  assert.equal("token" in res, false);
});

test("el login de escritorio usa el clasificador y muestra la pantalla bloqueante (A1)", () => {
  const hook = leer("../../auth/hooks/useLoginForm.ts");
  assert.match(hook, /classifyLoginFailure/);
  assert.match(hook, /CAPABILITIES\.offline/);

  const pantalla = leer("../../auth/index.tsx");
  assert.match(pantalla, /loginBlock/);
  assert.match(pantalla, /loginBlock\.title/);
  assert.match(pantalla, /loginBlock\.message/);
});
