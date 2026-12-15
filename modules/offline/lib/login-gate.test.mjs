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

function errorConRespuesta(status, data, message = `Request failed with status code ${status}`) {
  const error = new Error(message);
  error.isAxiosError = true;
  error.response = { status, data };
  return error;
}

// El sidecar (y el proxy web) contestan 500/503 con el error crudo de axios
// cuando no hay salida a internet. Sin clasificarlo, el cajero ve
// "getaddrinfo ENOTFOUND ..." en vez del bloqueo de turno.
test("un 500 del proxy con cuerpo getaddrinfo es bloqueo de internet en escritorio", () => {
  const error = errorConRespuesta(500, {
    success: false,
    message: "getaddrinfo ENOTFOUND api.medizins.com",
  });

  const res = classifyLoginFailure(error, { offlineEnabled: true });

  assert.equal(res.kind, "needs-internet");
  assert.equal(res.code, LOGIN_NEEDS_INTERNET_CODE);
  assert.equal(res.block?.code, LOGIN_NEEDS_INTERNET_CODE);
  assert.equal(res.block?.title, "Se necesita internet para iniciar el turno");
  assert.equal(res.block?.title, LOGIN_NEEDS_INTERNET_TITLE);
  assert.match(res.message, /iniciar el turno/i);
});

// El sidecar offline contesta 503 con el codigo explicito NEEDS_INTERNET.
test("un 503 del sidecar con code NEEDS_INTERNET es bloqueo de internet", () => {
  for (const status of [500, 503]) {
    const error = errorConRespuesta(status, {
      success: false,
      offline: true,
      code: "NEEDS_INTERNET",
      message: "Esta operación necesita internet",
    });

    const res = classifyLoginFailure(error, { offlineEnabled: true });

    assert.equal(res.kind, "needs-internet", `status: ${status}`);
    assert.equal(res.code, LOGIN_NEEDS_INTERNET_CODE);
    assert.equal(res.block?.title, LOGIN_NEEDS_INTERNET_TITLE);
  }
});

// Otros sintomas de transporte con respuesta 5xx: ENOTFOUND/ECONNREFUSED/etc.
test("un 500 con mensaje de red conocido es bloqueo de internet", () => {
  for (const mensaje of [
    "connect ECONNREFUSED 127.0.0.1:443",
    "ETIMEDOUT al contactar el API",
    "Network Error",
    "ENOTFOUND api.medizins.com",
  ]) {
    const error = errorConRespuesta(502, { success: false, message: mensaje });
    const res = classifyLoginFailure(error, { offlineEnabled: true });

    assert.equal(res.kind, "needs-internet", `mensaje: ${mensaje}`);
    assert.equal(res.block?.title, LOGIN_NEEDS_INTERNET_TITLE);
  }
});

// Un 5xx del backend sin sintoma de red NO es falta de internet: es un error
// explicito con el mensaje del servidor (A2).
test("un 500 del backend sin sintoma de red sigue siendo error explicito", () => {
  const error = errorConRespuesta(500, {
    success: false,
    message: "Error interno del servidor",
  });

  const res = classifyLoginFailure(error, { offlineEnabled: true });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.equal(res.message, "Error interno del servidor");
});

// 401/400 de credenciales siguen siendo errores explicitos del backend.
test("un 401 de credenciales invalidas es error explicito", () => {
  const error = errorConRespuesta(401, {
    success: false,
    message: "Usuario o contraseña incorrectos",
  });

  const res = classifyLoginFailure(error, { offlineEnabled: true });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.equal(res.message, "Usuario o contraseña incorrectos");
});

// En la web no existe pantalla bloqueante de escritorio: el 500 de red sigue
// siendo el error de conexion de siempre (S9/G1).
test("en la web un 500 de red no muestra el bloqueo de escritorio", () => {
  const error = errorConRespuesta(500, {
    success: false,
    message: "getaddrinfo ENOTFOUND api.medizins.com",
  });

  const res = classifyLoginFailure(error, { offlineEnabled: false });

  assert.equal(res.kind, "explicit-error");
  assert.equal(res.block, null);
  assert.doesNotMatch(res.message, /iniciar el turno/i);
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
