import test from "node:test";
import assert from "node:assert/strict";

import { loadAgent, saveAgent } from "./agent-cache.ts";
import { openBaseDePrueba } from "./testing.mjs";
import {
  CLOCK_TAMPERED_CODE,
  clearLease,
  isLeaseUsable,
  loadLease,
  recordLeaseClockCheck,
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

// H1 (S27): atrasar el reloj respecto de la ultima hora vista falla cerrado. Ya
// no alcanza con el piso: un reloj que va hacia atras es manipulacion.
test("atrasar el reloj falla cerrado y no devuelve tiempo de lease (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-atraso");
  saveLease(driver, lease({ maxOfflineHours: 3, serverTimeSeen: "2026-01-01T10:30:00.000Z" }));

  const guardado = loadLease(driver);

  // Reloj local atrasado respecto de la ultima hora vista: no habilita.
  assert.equal(isLeaseUsable(guardado, "2026-01-01T08:00:00.000Z"), false);

  // Con el reloj a la par, el tope de horas offline sigue mandando.
  assert.equal(isLeaseUsable(guardado, "2026-01-01T11:00:00.000Z"), true);

  // Y una vez que el servidor confirmo mas de 2 h desde la apertura, ya no sirve.
  saveLease(driver, lease({ maxOfflineHours: 2, serverTimeSeen: "2026-01-01T10:00:01.000Z" }));
  assert.equal(isLeaseUsable(loadLease(driver), "2026-01-01T10:30:00.000Z"), false);
});

// H1 (S27): cada verificacion local anota la hora mas alta vista y avanza un
// contador monotono persistido; si el reloj se atrasa respecto de esa marca, el
// chequeo falla cerrado con codigo y mensaje explicitos.
test("recordLeaseClockCheck avanza la marca y el contador monotono (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-reloj-contador");
  saveLease(driver, lease());

  const primero = recordLeaseClockCheck(driver, "2026-01-01T09:00:00.000Z");
  assert.equal(primero.ok, true);
  assert.equal(primero.highestTimeSeen, "2026-01-01T09:00:00.000Z");
  assert.equal(primero.clockChecks, 1);

  const segundo = recordLeaseClockCheck(driver, "2026-01-01T09:30:00.000Z");
  assert.equal(segundo.ok, true);
  assert.equal(segundo.highestTimeSeen, "2026-01-01T09:30:00.000Z");
  assert.equal(segundo.clockChecks, 2);

  // Atrasarse respecto de la marca falla cerrado: la marca no retrocede, pero el
  // contador sigue subiendo porque el chequeo se registro.
  const atras = recordLeaseClockCheck(driver, "2026-01-01T09:10:00.000Z");
  assert.equal(atras.ok, false);
  assert.equal(atras.code, CLOCK_TAMPERED_CODE);
  assert.match(atras.message, /reloj del equipo manipulado/i);
  assert.match(atras.message, /hora inválida/i);
  assert.equal(atras.highestTimeSeen, "2026-01-01T09:30:00.000Z");
  assert.equal(atras.clockChecks, 3);

  const guardado = loadLease(driver);
  assert.equal(guardado.highestTimeSeen, "2026-01-01T09:30:00.000Z");
  assert.equal(guardado.clockChecks, 3);
});

// H1: el reloj atrasado ANTES de la apertura del turno tambien es manipulacion:
// la marca arranca en la hora firmada por el backend.
test("un reloj anterior a la apertura del turno falla cerrado (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-reloj-apertura");
  saveLease(driver, lease());

  const gate = recordLeaseClockCheck(driver, "2026-01-01T07:59:59.000Z");
  assert.equal(gate.ok, false);
  assert.equal(gate.code, CLOCK_TAMPERED_CODE);
  assert.equal(gate.highestTimeSeen, "2026-01-01T08:00:00.000Z");
  assert.equal(isLeaseUsable(loadLease(driver), "2026-01-01T07:59:59.000Z"), false);
});

// H1: sin licencia no hay chequeo que anotar; el gate lo trata como sin turno.
test("recordLeaseClockCheck sin licencia devuelve null (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-reloj-sin-turno");
  assert.equal(recordLeaseClockCheck(driver, "2026-01-01T09:00:00.000Z"), null);
});

// H1: la salida segura es abrir un turno nuevo con internet: la licencia nueva
// (hora firmada por el backend) reinicia la marca y el contador.
test("una licencia nueva reinicia la marca del reloj (H1)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-reloj-nuevo");
  saveLease(driver, lease({ openedAt: "2026-01-01T08:00:00.000Z" }));

  assert.equal(recordLeaseClockCheck(driver, "2026-01-01T12:00:00.000Z").ok, true);
  assert.equal(recordLeaseClockCheck(driver, "2026-01-01T09:00:00.000Z").ok, false);

  saveLease(
    driver,
    lease({
      sesionCajaId: "ses-2",
      openedAt: "2026-01-01T13:00:00.000Z",
      expiresAt: "2026-01-02T01:00:00.000Z",
      serverTimeSeen: "2026-01-01T13:00:00.000Z",
    }),
  );

  const reiniciado = recordLeaseClockCheck(driver, "2026-01-01T13:05:00.000Z");
  assert.equal(reiniciado.ok, true);
  assert.equal(reiniciado.clockChecks, 1);
  assert.equal(reiniciado.highestTimeSeen, "2026-01-01T13:05:00.000Z");
});

// S7: al cerrar el turno la licencia local se puede borrar.
test("clearLease borra la licencia guardada (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-limpiar");
  saveLease(driver, lease());

  clearLease(driver);

  assert.equal(loadLease(driver), null);
});

// S18: el verificador del PIN pertenece al agente/terminal, no a la vida del
// lease. Limpiar la licencia (sesión cerrada por sí sola) no lo borra.
test("clearLease conserva el verificador de PIN cacheado del agente (S18)", async (t) => {
  const driver = await openBaseDePrueba(t, "lease-limpiar-pin");
  const verifier =
    "pbkdf2-sha256$210000$c2FsZC1kZS0xNi1ieXRlcw==$aGFzaC1kZS0zMi1ieXRlcy1wYXJhLXByb2Jhcg==";

  saveAgent(driver, {
    id: "agente-1",
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta"],
    pinHash: verifier,
    cachedAt: "2026-01-01T07:00:00.000Z",
  });
  saveLease(driver, lease({ sesionCajaId: "ses-1" }));
  saveLease(driver, lease({ sesionCajaId: "ses-2" }));

  clearLease(driver, "ses-2");
  assert.equal(loadAgent(driver, "agente-1").pinHash, verifier);

  clearLease(driver);
  assert.equal(loadAgent(driver, "agente-1").pinHash, verifier);
});
