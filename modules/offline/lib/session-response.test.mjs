import test from "node:test";
import assert from "node:assert/strict";

import { localSessionResponse, parseCashierSession, sessionIdFromOpenResponse } from "./session-response.ts";

// S21 (A3, B9): reabrir la app sin internet tiene que restaurar el turno activo
// que el POS sabe consumir. El sidecar responde la sesion local con los nombres
// que ya usa el POS y ademas los campos del lease; el parser acepta las dos
// formas.

const LEASE = {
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
};

test("la sesion local trae la forma que consume el POS y el lease (S21, A3, B9)", () => {
  const raw = localSessionResponse(LEASE);

  // Campos del lease firmado.
  assert.equal(raw.sesionCajaId, "ses-1");
  assert.equal(raw.cajaId, "caja-1");
  assert.equal(raw.agentId, "agente-1");
  assert.equal(raw.status, "open");
  assert.equal(raw.expiresAt, LEASE.expiresAt);

  // Nombres que lee el parser existente del POS.
  assert.equal(raw.id, "ses-1");
  assert.equal(raw.caja_id, "caja-1");
  assert.equal(raw.pharmacy_id, "farm-1");
  assert.equal(raw.usuario_apertura_id, "agente-1");
  assert.equal(raw.fecha_apertura, LEASE.openedAt);
  assert.equal(raw.estado, "abierta");
  assert.equal(raw.estado_apertura, "aprobada");

  const parsed = parseCashierSession(raw);
  assert.equal(parsed.id, "ses-1");
  assert.equal(parsed.cashBoxId, "caja-1");
  assert.equal(parsed.pharmacyId, "farm-1");
  assert.equal(parsed.openedByUserId, "agente-1");
  assert.equal(parsed.openedAt, LEASE.openedAt);
  assert.equal(parsed.approvalStatus, "approved");
});

test("el parser acepta la forma snake_case del backend y la camelCase del lease", () => {
  const backend = parseCashierSession({
    id: "s-1",
    caja_id: "c-1",
    caja_nombre: "Caja 1",
    pharmacy_id: "f-1",
    usuario_apertura_id: "u-1",
    fecha_apertura: "2026-01-01T09:00:00.000Z",
    estado: "abierta",
    estado_apertura: "pendiente",
  });
  assert.equal(backend.id, "s-1");
  assert.equal(backend.cashBoxId, "c-1");
  assert.equal(backend.cashBoxName, "Caja 1");
  assert.equal(backend.status, "abierta");
  assert.equal(backend.approvalStatus, "pending");

  const lease = parseCashierSession({
    sesionCajaId: "s-2",
    cajaId: "c-2",
    pharmacyId: "f-2",
    agentId: "u-2",
    openedAt: "2026-01-01T09:00:00.000Z",
    status: "open",
  });
  assert.equal(lease.id, "s-2");
  assert.equal(lease.cashBoxId, "c-2");
  assert.equal(lease.pharmacyId, "f-2");
  assert.equal(lease.openedByUserId, "u-2");
  assert.equal(lease.approvalStatus, "approved");
});

// S1/C1: el id de la sesion de apertura se lee tambien del sobre ApiResponse.
test("sessionIdFromOpenResponse acepta el sobre data y la forma plana (S1)", () => {
  assert.equal(sessionIdFromOpenResponse({ success: true, data: { id: "ses-1" } }), "ses-1");
  assert.equal(sessionIdFromOpenResponse({ success: true, data: { sesion: { id: "ses-2" } } }), "ses-2");
  assert.equal(sessionIdFromOpenResponse({ id: "ses-3" }), "ses-3");
  assert.equal(sessionIdFromOpenResponse({ data: { sesion_caja_id: "ses-4" } }), "ses-4");
  assert.equal(sessionIdFromOpenResponse(null), "");
  assert.equal(sessionIdFromOpenResponse({ success: true, data: {} }), "");
});

