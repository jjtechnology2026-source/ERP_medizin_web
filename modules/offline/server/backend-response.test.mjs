import test from "node:test";
import assert from "node:assert/strict";

import { saveLease } from "../lib/repos/lease.ts";
import { upsertProducts } from "../lib/repos/catalog.ts";
import { getLocalOrder } from "../lib/repos/orders.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";
import { resolveBackendResult } from "./backend-response.ts";

// S25/A8: con red pero el backend caido (502/503/504) las escrituras que la cola
// local sabe guardar se degradan a local igual que sin red. Un 4xx real del
// backend (401, 403, 409) no se degrada: es una respuesta, no una caida.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

function leaseAbierto() {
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
  };
}

function modeloOrden(overrides = {}) {
  return {
    date: "2026-01-01T09:59:00.000Z",
    id: "ORD-0001",
    idAgent: "agente-1",
    idPharmacy: "farm-1",
    medications: [
      { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 2, lote: "L1", vat: 0 },
    ],
    totalreal: 12.34,
    totalsystem: 12.34,
    rate: 36.5,
    payments: [{ method: "cash", amount: 12.34, currency: "USD" }],
    client: { documento: "V-12345678", name: "Cliente Prueba" },
    saleStatus: "Completed",
    saleType: "Local",
    ...overrides,
  };
}

function pedidoVenta(driver) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    path: "/admin/Orders/insertorder",
    params: { sesion_caja_id: "ses-1" },
    body: [modeloOrden()],
    permits: [],
  };
}

test("un 503 del forwarder en la venta se degrada a local, persiste y responde la venta guardada (A8, S25)", async (t) => {
  const driver = await openBaseDePrueba(t, "backend-503-venta");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [
    {
      productId: "prod-1",
      pharmacyId: "farm-1",
      lote: "L1",
      barCode: "7590001",
      name: "Amoxicilina 500 mg",
      price: 617,
      basePrice: 500,
      stockServer: 10,
      syncedAt: "2026-01-01T09:00:00.000Z",
      ttlAt: "2026-01-01T09:05:00.000Z",
    },
  ]);

  const resolucion = resolveBackendResult("/admin/Orders/insertorder", {
    ok: true,
    status: 503,
    body: { success: false, message: "service unavailable" },
  });

  assert.equal(resolucion.action, "local");

  const local = await handleOfflineRequest(pedidoVenta(driver));

  assert.equal(local.status, 201);
  assert.deepEqual(local.body, {
    success: true,
    offline: true,
    orderId: "ORD-0001",
    id: "ORD-0001",
    message: "guardada local",
  });
  assert.notEqual(getLocalOrder(driver, "ORD-0001"), null);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 1);
});

test("502 y 504 degradan las escrituras encoladas; 409 y 401 se propagan intactos (A8, S25)", () => {
  for (const status of [502, 503, 504]) {
    assert.equal(
      resolveBackendResult("/admin/Orders/insertorder", { ok: true, status, body: {} }).action,
      "local",
      `order.created/${status}`,
    );
    assert.equal(
      resolveBackendResult("/admin/transacciones", { ok: true, status, body: {} }).action,
      "local",
      `transaccion/${status}`,
    );
    assert.equal(
      resolveBackendResult("/admin/arqueos", { ok: true, status, body: {} }).action,
      "local",
      `arqueo/${status}`,
    );
    assert.equal(
      resolveBackendResult("/admin/farmacias/farm-1/z-reports", { ok: true, status, body: {} }).action,
      "local",
      `z.report/${status}`,
    );
    assert.equal(
      resolveBackendResult("/admin/farmacias/farm-1/z-reports/captura-maquina", {
        ok: true,
        status,
        body: {},
      }).action,
      "local",
      `z.captura/${status}`,
    );
  }

  for (const status of [401, 403, 409]) {
    const body = { success: false, code: `HTTP_${status}`, message: "respuesta real" };
    const resolucion = resolveBackendResult("/admin/Orders/insertorder", {
      ok: true,
      status,
      body,
    });
    assert.deepEqual(resolucion, { action: "response", status, body }, `${status} se propaga`);
  }
});

test("un 503 en lectura o en una ruta sin cola local no se degrada (A8, S25)", () => {
  for (const path of [
    "/admin/pharmacy/farm-1/medications/cursor",
    "/admin/sesiones/activa",
    "/admin/sesiones/cierre",
  ]) {
    const resolucion = resolveBackendResult(path, {
      ok: true,
      status: 503,
      body: { error: "caido" },
    });
    assert.deepEqual(resolucion, {
      action: "response",
      status: 503,
      body: { error: "caido" },
    });
  }
});
