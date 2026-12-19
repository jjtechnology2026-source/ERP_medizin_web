import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { saveLease } from "../lib/repos/lease.ts";
import { Z_RECAPTURE_PATH, localHandlerFor } from "../lib/gate.ts";
import { handleOfflineRequest } from "./dispatch.ts";
import { openField } from "../lib/db/field-crypto.ts";

// Caso C10 de `odd/tasks/pos-offline-desktop.md`: el Z fisico se pierde y se
// recaptura desde la lectura de la maquina que el POS ya tiene. La recaptura es
// una accion local: encola un `z.report` en la misma cola que T27 (idempotente
// por turno/fecha/origen/numero) y audita quien la hizo y por que.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

function leaseAbierto(overrides = {}) {
  return {
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agentId: "agente-1",
    pharmacyId: "farm-1",
    serieFiscal: "00",
    openedAt: "2026-01-01T09:00:00.000Z",
    expiresAt: "2026-01-01T17:00:00.000Z",
    maxOfflineHours: 8,
    signature: "firma-de-prueba",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: "2026-01-01T09:00:00.000Z",
    ...overrides,
  };
}

function cuerpoRecaptura(overrides = {}) {
  return {
    fiscal_date: "2026-01-01",
    z_number: 55,
    maquina: {
      serial_maquina: "SER-9",
      z_report: { numero: 55, total_ves: 1234.5, ultimo_documento: 10 },
    },
    motivo: "Z fisico extraviado en caja; se recaptura desde la lectura de la maquina",
    ...overrides,
  };
}

function pedido(driver, body, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    path: Z_RECAPTURE_PATH,
    params: {},
    body,
    ...overrides,
  };
}

test("la ruta local de recaptura del Z existe y es escritura (C10)", () => {
  assert.equal(typeof Z_RECAPTURE_PATH, "string");
  assert.deepEqual(localHandlerFor(Z_RECAPTURE_PATH), { kind: "z.recapture", write: true });
});

test("la recaptura encola el z.report desde la lectura de la maquina y audita quien y por que (C10)", async (t) => {
  const driver = await openBaseDePrueba(t, "c10-recaptura");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(pedido(driver, cuerpoRecaptura()));

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.offline, true);
  assert.equal(res.body.pending, true);
  assert.equal(res.body.recaptured, true);
  assert.equal(res.body.data.z_number, 55);
  assert.equal(res.body.data.fiscal_date, "2026-01-01");
  assert.equal(res.body.data.origen, "maquina_fiscal");
  assert.equal(res.body.data.libro_estado, "Pendiente");
  assert.equal(res.body.audit.agentId, "agente-1");
  assert.match(res.body.audit.reason, /extraviado/);

  const filas = driver.all(
    `SELECT seq, kind, entity_id AS entityId, idempotency_key AS key, state, payload_json AS payload
       FROM outbox ORDER BY seq`,
  );
  assert.equal(filas.length, 1);
  assert.equal(filas[0].kind, "z.report");
  assert.equal(filas[0].state, "pending");
  assert.equal(filas[0].key, "z.report:ses-1:2026-01-01:maquina_fiscal:55");
  const payload = JSON.parse(openField(driver, filas[0].payload));
  assert.equal(payload.capturaMaquina.z_number_maquina, 55);
  assert.equal(payload.capturaMaquina.fiscal_serial, "SER-9");
  assert.equal(payload.capturaMaquina.maquina.total, 1234.5);
  assert.equal(payload.capturaMaquina.maquina.doc_to, "10");
  assert.equal(payload.capturaMaquina.maquina.serial_maquina, undefined);
  assert.equal(payload.registro.fiscal_serial, "SER-9");
  assert.equal(payload.registro.origen, "maquina_fiscal");
  assert.equal(payload.registro.sesion_caja_id, "ses-1");

  // Auditoria: quien la hizo y por que.
  const auditoria = driver.all(
    "SELECT phase, kind, outcome, payload_excerpt AS payloadExcerpt FROM sync_log ORDER BY id",
  );
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].phase, "audit");
  assert.equal(auditoria[0].kind, "z.report");
  assert.equal(auditoria[0].outcome, "recapture");
  const auditPayload = JSON.parse(auditoria[0].payloadExcerpt);
  assert.equal(auditPayload.agentId, "agente-1");
  assert.match(auditPayload.reason, /extraviado/);
  assert.equal(auditPayload.idempotencyKey, "z.report:ses-1:2026-01-01:maquina_fiscal:55");
});

test("la recaptura del mismo Z es idempotente por turno, fecha, origen y numero (C10)", async (t) => {
  const driver = await openBaseDePrueba(t, "c10-idempotente");
  saveLease(driver, leaseAbierto());

  const primera = await handleOfflineRequest(pedido(driver, cuerpoRecaptura()));
  const segunda = await handleOfflineRequest(
    pedido(driver, cuerpoRecaptura({ motivo: "reintento del cajero" })),
  );

  assert.equal(primera.status, 201);
  assert.equal(segunda.status, 201);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'z.report'").total, 1);

  const fila = driver.get("SELECT seq FROM outbox WHERE kind = 'z.report'");
  assert.equal(segunda.body.data.id, `Z-OFFLINE-${fila.seq}`);
});

test("una recaptura sin motivo se rechaza explicitamente y sin encolar ni auditar (C10)", async (t) => {
  const driver = await openBaseDePrueba(t, "c10-sin-motivo");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(pedido(driver, cuerpoRecaptura({ motivo: "" })));

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, "Z_RECAPTURE_REASON_REQUIRED");
  assert.match(res.body.message, /motivo/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM sync_log").total, 0);
});

test("una recaptura sin lectura de maquina se rechaza y no guarda nada (C10)", async (t) => {
  const driver = await openBaseDePrueba(t, "c10-sin-lectura");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(pedido(driver, cuerpoRecaptura({ maquina: null })));

  assert.equal(res.status, 400);
  assert.equal(res.body.code, "Z_INVALID");
  assert.match(res.body.message, /lecturaMaquina/);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM sync_log").total, 0);
});

test("sin turno abierto la recaptura del Z no inventa un cierre (C10)", async (t) => {
  const driver = await openBaseDePrueba(t, "c10-sin-turno");

  const res = await handleOfflineRequest(pedido(driver, cuerpoRecaptura()));

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "NO_SESSION");
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

test("la UI de recaptura del Z se monta en la bandeja y no existe en la web (C10)", () => {
  const componente = leer("../components/OfflineZRecapture.tsx");

  assert.match(componente, /if \(!CAPABILITIES\.offline\) return null;/);
  assert.ok(
    componente.indexOf("if (!CAPABILITIES.offline) return null;") <
      componente.indexOf("<OfflineZRecaptureActive />"),
    "la guarda de capacidad va antes de renderizar",
  );
  assert.match(componente, /Z_RECAPTURE_PATH/);

  const panel = leer("../components/OfflinePendingPanel.tsx");
  assert.match(panel, /import OfflineZRecapture from "\.\/OfflineZRecapture\.tsx";/);
  assert.equal((panel.match(/<OfflineZRecapture\s*\/>/g) ?? []).length, 1);
});
