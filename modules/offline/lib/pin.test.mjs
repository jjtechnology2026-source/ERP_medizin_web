import test from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./db/driver.ts";
import { migrate } from "./db/migrate.ts";
import { saveAgent } from "./repos/agent-cache.ts";
import { clearLease, saveLease } from "./repos/lease.ts";
import { listPinAttempts } from "./repos/pin-attempts.ts";
import {
  MAX_PIN_ATTEMPTS,
  PIN_LOCK_MINUTES,
  isSupervisorApproval,
  requireOfflinePin,
} from "./pin.ts";

// Gate de PIN offline, bloqueo por intentos y auditoría (S18 / casos D3 y H5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El PIN se valida contra el verificador que viaja firmado en el lease. Cada
// intento queda en `pin_attempt`; 3 fallos seguidos bloquean 5 minutos y el
// bloqueo sobrevive a reiniciar la aplicación porque vive en SQLite.

const AGENT = "agente-1";
const PIN = "1234";
const T0 = "2026-01-01T10:00:00.000Z";
const ITERATIONS = 210_000;
const SALT = Buffer.from("sal-de-16-bytesX", "utf8");

function verifierFor(pin = PIN) {
  const hash = pbkdf2Sync(pin, SALT, ITERATIONS, 32, "sha256");
  return `pbkdf2-sha256$${ITERATIONS}$${SALT.toString("base64")}$${hash.toString("base64")}`;
}

async function baseDePrueba(t, label) {
  const dir = await mkdtemp(join(tmpdir(), `pos-offline-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = join(dir, "pos.db");
  const driver = await openSqliteDriver(file);
  migrate(driver);
  t.after(() => {
    try {
      driver.close();
    } catch {
      // ya cerrada
    }
  });

  return { driver, file };
}

function cachearAgente(driver, pinHash = verifierFor()) {
  saveAgent(driver, {
    id: AGENT,
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta"],
    pinHash,
    cachedAt: "2026-01-01T09:00:00.000Z",
  });
}

function masMinutos(iso, minutos) {
  return new Date(Date.parse(iso) + minutos * 60_000).toISOString();
}

function leaseDelAgente() {
  return {
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agentId: AGENT,
    pharmacyId: "farm-1",
    terminalId: "term-1",
    serieFiscal: null,
    openedAt: T0,
    expiresAt: masMinutos(T0, 12 * 60),
    maxOfflineHours: 12,
    signature: "ed25519:abc",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: T0,
    highestTimeSeen: T0,
    clockChecks: 0,
  };
}

// S18: sin PIN no hay validación y la acción no se autoriza. No consume intentos.
test("sin PIN la respuesta es PIN_REQUIRED y no consume intentos (S18)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-requerido");
  cachearAgente(driver);

  const resultado = requireOfflinePin(driver, AGENT, null, T0);

  assert.equal(resultado.ok, false);
  assert.equal(resultado.code, "PIN_REQUIRED");
  assert.match(resultado.message, /PIN/);
  assert.equal(resultado.attemptsLeft, undefined);

  const auditoria = listPinAttempts(driver, AGENT);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].result, "required");
  assert.equal(auditoria[0].failedStreak, 0);
});

// S18/D3: el PIN correcto autoriza la acción.
test("el PIN correcto autoriza la acción y queda auditado (S18)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-ok");
  cachearAgente(driver);

  const resultado = requireOfflinePin(driver, AGENT, PIN, T0);

  assert.equal(resultado.ok, true);
  assert.equal(resultado.code, "ok");

  const auditoria = listPinAttempts(driver, AGENT);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].agentId, AGENT);
  assert.equal(auditoria[0].at, T0);
  assert.equal(auditoria[0].result, "ok");
  assert.equal(auditoria[0].failedStreak, 0);
  assert.equal(auditoria[0].lockedUntil, null);
});

// H5: menos de 3 fallos devuelven PIN_INVALID con los intentos restantes. El
// tercero bloquea 5 minutos y responde PIN_LOCKED con los minutos restantes.
test("3 PIN incorrectos bloquean 5 minutos y el bloqueo informa los minutos restantes (H5)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-bloqueo");
  cachearAgente(driver);

  const M0 = 1_000_000;
  const primero = requireOfflinePin(driver, AGENT, "0000", T0, M0);
  assert.equal(primero.ok, false);
  assert.equal(primero.code, "PIN_INVALID");
  assert.equal(primero.attemptsLeft, 2);
  assert.match(primero.message, /2/);

  const segundo = requireOfflinePin(driver, AGENT, "0000", T0, M0);
  assert.equal(segundo.ok, false);
  assert.equal(segundo.code, "PIN_INVALID");
  assert.equal(segundo.attemptsLeft, 1);

  const tercero = requireOfflinePin(driver, AGENT, "0000", T0, M0);
  assert.equal(tercero.ok, false);
  assert.equal(tercero.code, "PIN_LOCKED");
  assert.equal(tercero.remainingMinutes, PIN_LOCK_MINUTES);
  assert.equal(tercero.lockedUntil, masMinutos(T0, PIN_LOCK_MINUTES));
  assert.match(tercero.message, /5/);

  // Durante el bloqueo ni el PIN correcto pasa.
  const durante = requireOfflinePin(driver, AGENT, PIN, masMinutos(T0, 2), M0 + 2 * 60_000);
  assert.equal(durante.ok, false);
  assert.equal(durante.code, "PIN_LOCKED");
  assert.equal(durante.remainingMinutes, 3);

  // La auditoría guarda todos los intentos y el estado de bloqueo.
  const auditoria = listPinAttempts(driver, AGENT);
  assert.equal(auditoria.length, 4);
  assert.deepEqual(
    auditoria.map((fila) => [fila.result, fila.failedStreak, fila.lockedUntil]),
    [
      ["invalid", 1, null],
      ["invalid", 2, null],
      ["locked", 3, masMinutos(T0, PIN_LOCK_MINUTES)],
      ["locked", 3, masMinutos(T0, PIN_LOCK_MINUTES)],
    ],
  );

  // Cumplidos los 5 minutos (en ambos relojes), el PIN correcto vuelve a autorizar.
  const despues = requireOfflinePin(
    driver,
    AGENT,
    PIN,
    masMinutos(T0, PIN_LOCK_MINUTES + 1),
    M0 + (PIN_LOCK_MINUTES + 1) * 60_000,
  );
  assert.equal(despues.ok, true);
  assert.equal(despues.code, "ok");
  assert.equal(listPinAttempts(driver, AGENT).length, 5);
});

// H5: el contador de intentos por agente es independiente y el PIN correcto
// reinicia la racha.
test("el PIN correcto reinicia la racha de intentos (H5)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-racha");
  cachearAgente(driver);

  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, PIN, T0).ok, true);

  // Tras el acierto, un fallo vuelve a dejar 2 intentos (no 0 ni bloqueo).
  const otroFallo = requireOfflinePin(driver, AGENT, "0000", T0);
  assert.equal(otroFallo.code, "PIN_INVALID");
  assert.equal(otroFallo.attemptsLeft, MAX_PIN_ATTEMPTS - 1);
});

// H5: el bloqueo vive en SQLite y sobrevive a cerrar y reabrir la aplicación.
test("el bloqueo por intentos sobrevive a reiniciar la aplicación (H5)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-pin-reinicio-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "pos.db");

  const primera = await openSqliteDriver(file);
  migrate(primera);
  cachearAgente(primera);
  assert.equal(requireOfflinePin(primera, AGENT, "0000", T0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(primera, AGENT, "0000", T0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(primera, AGENT, "0000", T0).code, "PIN_LOCKED");
  primera.close();

  const segunda = await openSqliteDriver(file);
  t.after(() => {
    try {
      segunda.close();
    } catch {
      // ya cerrada
    }
  });
  migrate(segunda);

  const trasReinicio = requireOfflinePin(segunda, AGENT, PIN, masMinutos(T0, 1));
  assert.equal(trasReinicio.ok, false);
  assert.equal(trasReinicio.code, "PIN_LOCKED");
  assert.equal(trasReinicio.remainingMinutes, 4);
  assert.equal(listPinAttempts(segunda, AGENT).length, 4);
});

// S18/D3: el PIN correcto emite una aprobación de supervisor con marca interna
// (no un booleano ni un objeto plano copiable).
test("el PIN correcto emite una aprobación de supervisor con marca (S18, D3)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-aprobacion");
  cachearAgente(driver);

  const resultado = requireOfflinePin(driver, AGENT, PIN, T0);

  assert.equal(resultado.ok, true);
  assert.equal(resultado.approval?.agentId, AGENT);
  assert.equal(resultado.approval?.approvedAt, T0);
  assert.equal(isSupervisorApproval(resultado.approval), true);
  assert.equal(isSupervisorApproval({ agentId: AGENT, approvedAt: T0 }), false);
  assert.equal(isSupervisorApproval(true), false);
  assert.equal(isSupervisorApproval({ ...resultado.approval }), false);
  assert.equal(Object.isFrozen(resultado.approval), true);
});

// S18/H5: un PIN incorrecto, un agente bloqueado o sin verificador nunca emiten
// una aprobación de supervisor.
test("un PIN incorrecto, bloqueado o sin verificador nunca emiten aprobación (S18, H5)", async (t) => {
  const incorrecto = await baseDePrueba(t, "pin-aprobacion-incorrecto");
  cachearAgente(incorrecto.driver);
  const fallo = requireOfflinePin(incorrecto.driver, AGENT, "0000", T0);
  assert.equal(fallo.ok, false);
  assert.equal(fallo.approval, undefined);

  const bloqueado = await baseDePrueba(t, "pin-aprobacion-bloqueado");
  cachearAgente(bloqueado.driver);
  requireOfflinePin(bloqueado.driver, AGENT, "0000", T0);
  requireOfflinePin(bloqueado.driver, AGENT, "0000", T0);
  const tercero = requireOfflinePin(bloqueado.driver, AGENT, "0000", T0);
  assert.equal(tercero.code, "PIN_LOCKED");
  assert.equal(tercero.approval, undefined);
  const durante = requireOfflinePin(bloqueado.driver, AGENT, PIN, masMinutos(T0, 1));
  assert.equal(durante.ok, false);
  assert.equal(durante.code, "PIN_LOCKED");
  assert.equal(durante.approval, undefined);

  const sinVerificador = await baseDePrueba(t, "pin-aprobacion-sin-verificador");
  cachearAgente(sinVerificador.driver, "");
  const sin = requireOfflinePin(sinVerificador.driver, AGENT, PIN, T0);
  assert.equal(sin.code, "PIN_NOT_CONFIGURED");
  assert.equal(sin.approval, undefined);
});

// S18: sin verificador configurado (o con uno corrupto) la acción queda bloqueada
// con un mensaje explícito que no dice qué parte falló, y nunca autoriza.
test("sin verificador configurado o corrupto la acción queda bloqueada (S18)", async (t) => {
  for (const pinHash of ["", "pbkdf2-sha256$210000$roto$roto", "$argon2id$v=19$hash"]) {
    const { driver } = await baseDePrueba(t, "pin-sin-verificador");
    cachearAgente(driver, pinHash);

    const resultado = requireOfflinePin(driver, AGENT, PIN, T0);

    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, "PIN_NOT_CONFIGURED");
    assert.match(resultado.message, /no tiene un PIN válido configurado/i);
    assert.doesNotMatch(resultado.message, /salt|hash|base64|pbkdf2-sha256\$210000/i);

    // Un verificador inexistente no incrementa la racha de intentos.
    const auditoria = listPinAttempts(driver, AGENT);
    assert.equal(auditoria.length, 1);
    assert.equal(auditoria[0].result, "no_verifier");
    assert.equal(auditoria[0].failedStreak, 0);
  }
});

// S18/H4 (decisión: el PIN sensible es el del mismo agente): aunque la sesión
// se haya cerrado por sí sola (clearLease), el verificador cacheado sigue vivo
// y el mismo agente autoriza con su PIN, con la marca interna de aprobación.
test("tras cerrar la sesión por sí sola el PIN del mismo agente sigue autorizando (S18)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-tras-cerrar-sesion");
  cachearAgente(driver);
  saveLease(driver, leaseDelAgente());

  clearLease(driver);

  const resultado = requireOfflinePin(driver, AGENT, PIN, T0);

  assert.equal(resultado.ok, true);
  assert.equal(resultado.code, "ok");
  assert.equal(resultado.approval?.agentId, AGENT);
  assert.equal(resultado.approval?.approvedAt, T0);
  assert.equal(isSupervisorApproval(resultado.approval), true);
  assert.equal(Object.isFrozen(resultado.approval), true);

  const auditoria = listPinAttempts(driver, AGENT);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].result, "ok");
});

// H5: el PIN incorrecto sigue bloqueando tras clearLease y el bloqueo sobrevive
// a cerrar y reabrir la aplicación; ni el PIN correcto pasa durante el bloqueo.
test("tras cerrar la sesión el PIN incorrecto sigue bloqueando y el bloqueo sobrevive (H5)", async (t) => {
  const { driver, file } = await baseDePrueba(t, "pin-bloqueo-tras-cerrar");
  cachearAgente(driver);
  saveLease(driver, leaseDelAgente());
  clearLease(driver);

  const M0 = 3_000_000;
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_LOCKED");

  // Volver a limpiar la licencia no borra el bloqueo ni el verificador.
  clearLease(driver);

  const durante = requireOfflinePin(driver, AGENT, PIN, masMinutos(T0, 1), M0 + 60_000);
  assert.equal(durante.ok, false);
  assert.equal(durante.code, "PIN_LOCKED");
  assert.equal(durante.remainingMinutes, 4);
  assert.equal(durante.approval, undefined);

  driver.close();
  const segunda = await openSqliteDriver(file);
  t.after(() => {
    try {
      segunda.close();
    } catch {
      // ya cerrada
    }
  });
  migrate(segunda);

  const trasReinicio = requireOfflinePin(segunda, AGENT, PIN, masMinutos(T0, 1), M0 + 60_000);
  assert.equal(trasReinicio.ok, false);
  assert.equal(trasReinicio.code, "PIN_LOCKED");
  assert.equal(trasReinicio.remainingMinutes, 4);
  assert.equal(listPinAttempts(segunda, AGENT).length, 5);

  // Cumplido el bloqueo, el mismo agente vuelve a autorizar aunque no haya lease.
  const despues = requireOfflinePin(
    segunda,
    AGENT,
    PIN,
    masMinutos(T0, PIN_LOCK_MINUTES + 1),
    M0 + (PIN_LOCK_MINUTES + 1) * 60_000,
  );
  assert.equal(despues.ok, true);
  assert.equal(isSupervisorApproval(despues.approval), true);
  assert.equal(listPinAttempts(segunda, AGENT).length, 6);
});

// H5/S1: adelantar el reloj de pared no puede vencer el bloqueo de 5 minutos.
// El uptime monotono sigue midiendo el tiempo real aunque la hora salte.
test("adelantar el reloj de pared no saltea el bloqueo de PIN (H5)", async (t) => {
  const { driver } = await baseDePrueba(t, "pin-reloj-adelante");
  cachearAgente(driver);
  const M0 = 2_000_000;

  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_INVALID");
  assert.equal(requireOfflinePin(driver, AGENT, "0000", T0, M0).code, "PIN_LOCKED");

  // El atacante salta el reloj 6 minutos (el monotono no avanzo).
  const saltado = requireOfflinePin(
    driver,
    AGENT,
    PIN,
    masMinutos(T0, PIN_LOCK_MINUTES + 1),
    M0,
  );
  assert.equal(saltado.ok, false);
  assert.equal(saltado.code, "PIN_LOCKED");
  assert.equal(saltado.remainingMinutes, PIN_LOCK_MINUTES);

  // Pasados de verdad los 5 minutos (uptime monotono), recien ahi autoriza.
  const real = requireOfflinePin(
    driver,
    AGENT,
    PIN,
    masMinutos(T0, PIN_LOCK_MINUTES + 1),
    M0 + (PIN_LOCK_MINUTES + 1) * 60_000,
  );
  assert.equal(real.ok, true);
});

