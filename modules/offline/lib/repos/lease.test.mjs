import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import {
  clearLease,
  isLeaseUsable,
  loadLease,
  recordServerTimeSeen,
  saveLease,
} from "./lease.ts";

// Lease del turno (S3, S4, S7 / casos A3, A4, H1 de
// `odd/tasks/pos-offline-desktop.md`). El lease es la licencia para vender sin
// internet: si se puede estirar adelantando el reloj, no es una licencia.

function lease(overrides = {}) {
  return {
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agentId: "agente-1",
    pharmacyId: "farm-1",
    serieFiscal: "00-12345678",
    openedAt: "2026-01-01T08:00:00.000Z",
    expiresAt: "2026-01-01T20:00:00.000Z",
    maxOfflineHours: 12,
    signature: "ed25519:abc",
    status: "open",
    saldoTeoricoApertura: 50000,
    serverTimeSeen: "2026-01-01T08:00:00.000Z",
    ...overrides,
  };
}

// S7: el lease sobrevive a cerrar y abrir la app.
test("saveLease y loadLease conservan todos los campos del turno (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-guardar");

  assert.equal(loadLease(driver), null);

  saveLease(driver, lease());

  const guardado = loadLease(driver);
  assert.equal(guardado.sesionCajaId, "ses-1");
  assert.equal(guardado.cajaId, "caja-1");
  assert.equal(guardado.agentId, "agente-1");
  assert.equal(guardado.serieFiscal, "00-12345678");
  assert.equal(guardado.maxOfflineHours, 12);
  assert.equal(guardado.saldoTeoricoApertura, 50000);
  assert.equal(guardado.serverTimeSeen, "2026-01-01T08:00:00.000Z");
});

// A3/A4: con lease vigente se opera; vencido por `expires_at` o por
// `max_offline_hours`, no.
test("isLeaseUsable respeta expires_at y max_offline_hours (A3, A4)", async (t) => {
  const vigente = lease({ maxOfflineHours: 8 });

  assert.equal(isLeaseUsable(vigente, "2026-01-01T15:00:00.000Z"), true);

  // Paso el tope de horas offline aunque el lease formal siga vigente.
  assert.equal(isLeaseUsable(vigente, "2026-01-01T16:00:01.000Z"), false);

  // Paso el vencimiento formal del lease (12 h desde la apertura).
  assert.equal(isLeaseUsable(lease(), "2026-01-01T20:00:00.000Z"), false);

  // Un turno cerrado no habilita nada.
  assert.equal(isLeaseUsable(lease({ status: "closed" }), "2026-01-01T09:00:00.000Z"), false);

  assert.equal(isLeaseUsable(null, "2026-01-01T09:00:00.000Z"), false);
});

// H1: adelantar el reloj no estira la licencia; atrasarlo tampoco, porque
// `server_time_seen` es el piso y nunca retrocede.
test("recordServerTimeSeen nunca retrocede (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-reloj");
  saveLease(driver, lease({ serverTimeSeen: "2026-01-01T10:00:00.000Z" }));

  recordServerTimeSeen(driver, "2026-01-01T09:00:00.000Z");
  assert.equal(loadLease(driver).serverTimeSeen, "2026-01-01T10:00:00.000Z");

  recordServerTimeSeen(driver, "2026-01-01T10:00:00.000Z");
  assert.equal(loadLease(driver).serverTimeSeen, "2026-01-01T10:00:00.000Z");

  recordServerTimeSeen(driver, "2026-01-01T11:30:00.000Z");
  assert.equal(loadLease(driver).serverTimeSeen, "2026-01-01T11:30:00.000Z");
});

// H1: con el reloj local atrasado, el piso es la ultima hora vista del servidor,
// asi que atrasar el reloj no devuelve horas de licencia.
test("atrasar el reloj no devuelve tiempo de lease (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-atraso");
  saveLease(driver, lease({ maxOfflineHours: 3, serverTimeSeen: "2026-01-01T10:30:00.000Z" }));

  const guardado = loadLease(driver);

  // Reloj local muy atrasado: el calculo arranca desde server_time_seen.
  assert.equal(isLeaseUsable(guardado, "2026-01-01T08:00:00.000Z"), true);

  // Y una vez que el servidor confirmo mas de 2 h desde la apertura, ya no sirve
  // aunque el reloj local diga que es temprano.
  saveLease(driver, lease({ maxOfflineHours: 2, serverTimeSeen: "2026-01-01T10:00:01.000Z" }));
  assert.equal(isLeaseUsable(loadLease(driver), "2026-01-01T08:00:00.000Z"), false);
});

// S7: al cerrar el turno la licencia local se puede borrar.
test("clearLease borra la licencia guardada (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-limpiar");
  saveLease(driver, lease());

  clearLease(driver);

  assert.equal(loadLease(driver), null);
});
