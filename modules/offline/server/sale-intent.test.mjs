import test from "node:test";
import assert from "node:assert/strict";

import { upsertProducts } from "../lib/repos/catalog.ts";
import { saveLease } from "../lib/repos/lease.ts";
import { createLocalOrder, getLocalOrder } from "../lib/repos/orders.ts";
import { setMeta } from "../lib/repos/meta.ts";
import { listRecentSyncLog } from "../lib/repos/sync-log.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";
import { readTraySnapshot } from "./status.ts";

// Intencion de venta antes de imprimir/cobrar (caso B2 y D11 de
// `odd/tasks/pos-offline-desktop.md`, S26).
//
// El POS imprime el ticket antes de persistir la venta. Para que un corte entre
// las dos cosas no se convierta en un comprobante sin venta, la terminal anota la
// intencion (id de orden + agente + hora) en SQLite antes de imprimir. Mientras
// una intencion quede sin resolver, no se cobra otra venta: hay que enlazarla a la
// venta guardada que lleva ese id o descartarla con un motivo (auditado). Las
// lecturas y el arqueo siguen funcionando.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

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

function producto(productId, barCode, lote, stockServer) {
  return {
    productId,
    pharmacyId: "farm-1",
    lote,
    barCode,
    name: `Producto ${productId}`,
    price: 617,
    basePrice: 500,
    stockServer,
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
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

function pedido(driver, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    params: {},
    body: null,
    ...overrides,
  };
}

/** Base con turno abierto, catalogo y tasa congelada: se puede vender. */
async function baseConTurno(t, etiqueta = "sale-intent") {
  const driver = await openBaseDePrueba(t, etiqueta);
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  setMeta(driver, "rate", "36.5");
  return driver;
}

function abrirIntencion(driver, orderId) {
  return handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent", body: { orderId } }),
  );
}

function vender(driver, orderId) {
  return handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [modeloOrden({ id: orderId })],
      params: { sesion_caja_id: "ses-1" },
    }),
  );
}

function estadoBase(driver) {
  return {
    ordenes: driver
      .all("SELECT id FROM order_local ORDER BY id")
      .map((fila) => fila.id),
    outbox: driver
      .all("SELECT seq, entity_id AS entityId FROM outbox ORDER BY seq")
      .map((fila) => ({ ...fila })),
    intenciones: driver
      .all("SELECT order_id AS orderId FROM sale_intent ORDER BY order_id")
      .map((fila) => fila.orderId),
  };
}

// B2/D11: la intencion se anota antes de imprimir y el snapshot la expone.
test("la intencion de venta se anota antes de cobrar y el snapshot la expone (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-anotar");

  const res = await abrirIntencion(driver, "ORD-0001");

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    success: true,
    offline: true,
    data: {
      intent: { orderId: "ORD-0001", agentId: "agente-1", createdAt: NOW },
    },
  });

  const snapshot = readTraySnapshot(driver);
  assert.deepEqual({ ...snapshot.saleIntent }, {
    orderId: "ORD-0001",
    agentId: "agente-1",
    createdAt: NOW,
  });

  // No se guardo ninguna venta todavia: solo la intencion.
  assert.equal(getLocalOrder(driver, "ORD-0001"), null);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

test("una intencion sin resolver bloquea cobrar otra venta sin tocar la base (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-bloqueo");
  await abrirIntencion(driver, "ORD-0001");
  const antes = estadoBase(driver);

  const res = await vender(driver, "ORD-0002");

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "SALE_INTENT_PENDING");
  assert.match(res.body.message, /ORD-0001/);
  assert.match(res.body.message, /enlázalo|descártalo/i);
  assert.deepEqual(res.body.reason, undefined);
  assert.deepEqual(estadoBase(driver), antes, "el rechazo no deja ninguna escritura");
});

test("la intencion no bloquea lecturas ni el arqueo del turno (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-lecturas");
  await abrirIntencion(driver, "ORD-0001");

  const sesion = await handleOfflineRequest(
    pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }),
  );
  assert.equal(sesion.status, 200);

  const catalogo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/pharmacy/farm-1/medications/cursor",
      method: "GET",
      params: { barCode: "7590001" },
    }),
  );
  assert.equal(catalogo.status, 200);
  assert.equal(catalogo.body.medications.length, 1);

  const arqueo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { sesion_caja_id: "ses-1", conteo_fisico: { ves: 0, usd: 0 } },
    }),
  );
  assert.equal(arqueo.status, 201);
  assert.equal(readTraySnapshot(driver).saleIntent.orderId, "ORD-0001");
});

test("cobrar la misma orden de la intencion persiste la venta y limpia la intencion (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-resolver");
  await abrirIntencion(driver, "ORD-0001");

  const res = await vender(driver, "ORD-0001");

  assert.equal(res.status, 201);
  assert.equal(res.body.orderId, "ORD-0001");
  assert.notEqual(getLocalOrder(driver, "ORD-0001"), null);
  assert.equal(readTraySnapshot(driver).saleIntent, null);

  // Ya limpio, se puede cobrar otra venta.
  const siguiente = await vender(driver, "ORD-0002");
  assert.equal(siguiente.status, 201);
});

test("una segunda intencion con otra orden se rechaza y la primera sigue (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-duplicada");
  await abrirIntencion(driver, "ORD-0001");

  const otra = await abrirIntencion(driver, "ORD-0002");
  assert.equal(otra.status, 409);
  assert.equal(otra.body.code, "SALE_INTENT_PENDING");
  assert.equal(otra.body.orderId, "ORD-0001");

  // La misma orden es idempotente: no duplica ni pisa la hora original.
  const misma = await abrirIntencion(driver, "ORD-0001");
  assert.equal(misma.status, 200);
  assert.deepEqual(estadoBase(driver).intenciones, ["ORD-0001"]);
  const filas = driver.get("SELECT count(*) AS total FROM sale_intent");
  assert.equal(filas.total, 1);
});

test("la intencion se limpia cuando el cajero cancela antes de imprimir (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-cancelar");
  await abrirIntencion(driver, "ORD-0001");

  const res = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent/clear", body: { orderId: "ORD-0001" } }),
  );

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    success: true,
    offline: true,
    data: { orderId: "ORD-0001", cleared: true },
  });
  assert.equal(readTraySnapshot(driver).saleIntent, null);

  // Repetir el cancelar no rompe: ya no habia intencion.
  const repetido = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent/clear", body: { orderId: "ORD-0001" } }),
  );
  assert.equal(repetido.status, 200);
  assert.equal(repetido.body.data.cleared, false);
});

test("enlazar la intencion exige que la venta con ese id exista en la terminal (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-enlazar");
  await abrirIntencion(driver, "ORD-0001");

  // Todavia no hay venta guardada con ese id: no se puede enlazar.
  const sinVenta = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent/link", body: { orderId: "ORD-0001" } }),
  );
  assert.equal(sinVenta.status, 409);
  assert.equal(sinVenta.body.code, "SALE_INTENT_ORDER_NOT_FOUND");
  assert.match(sinVenta.body.message, /ORD-0001/);
  assert.deepEqual(estadoBase(driver).intenciones, ["ORD-0001"]);

  // Corte despues de persistir y antes de limpiar: la venta existe con ese id.
  createLocalOrder(driver, {
    id: "ORD-0001",
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 1234,
    currency: "USD",
    rate: "36.5",
    items: [{ productId: "prod-1", lote: "L1", qty: 2, price: 617 }],
    payments: [{ metodo: "cash", moneda: "USD", montoOriginal: 1234, montoVes: 45041, tasa: "36.5" }],
    status: "pending",
    negativeStock: false,
    payload: {},
    deviceTime: "2026-01-01T09:59:00.000Z",
    createdAt: NOW,
  });

  const enlazada = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent/link", body: { orderId: "ORD-0001" } }),
  );
  assert.equal(enlazada.status, 200);
  assert.equal(enlazada.body.success, true);
  assert.equal(readTraySnapshot(driver).saleIntent, null);

  // El enlace queda auditado en la bitacora local.
  const auditoria = listRecentSyncLog(driver, 10).filter((fila) => fila.kind === "link");
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].phase, "sale-intent");
  assert.match(auditoria[0].payloadExcerpt, /ORD-0001/);

  // Ya resuelta, se puede cobrar otra venta.
  const siguiente = await vender(driver, "ORD-0004");
  assert.equal(siguiente.status, 201);
});

test("descartar la intencion exige motivo y queda auditado (B2)", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-descartar");
  await abrirIntencion(driver, "ORD-0001");

  const sinMotivo = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent/discard", body: { orderId: "ORD-0001" } }),
  );
  assert.equal(sinMotivo.status, 400);
  assert.equal(sinMotivo.body.code, "SALE_INTENT_REASON_REQUIRED");
  assert.deepEqual(estadoBase(driver).intenciones, ["ORD-0001"]);

  const enBlanco = await handleOfflineRequest(
    pedido(driver, {
      path: "/offline/sale-intent/discard",
      body: { orderId: "ORD-0001", reason: "   " },
    }),
  );
  assert.equal(enBlanco.status, 400);
  assert.equal(enBlanco.body.code, "SALE_INTENT_REASON_REQUIRED");

  const descartada = await handleOfflineRequest(
    pedido(driver, {
      path: "/offline/sale-intent/discard",
      body: { orderId: "ORD-0001", reason: "el ticket se rompió y no salió la venta" },
    }),
  );
  assert.equal(descartada.status, 200);
  assert.equal(descartada.body.success, true);
  assert.equal(readTraySnapshot(driver).saleIntent, null);

  const auditoria = listRecentSyncLog(driver, 10).filter((fila) => fila.kind === "discard");
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].phase, "sale-intent");
  assert.match(auditoria[0].payloadExcerpt, /ORD-0001/);
  assert.match(auditoria[0].payloadExcerpt, /el ticket se rompió/);

  const siguiente = await vender(driver, "ORD-0005");
  assert.equal(siguiente.status, 201);
});

// PRESERVE: sin intencion pendiente la venta se cobra y el snapshot no inventa una.
test("sin intencion pendiente la venta se guarda y el snapshot viene sin intencion", async (t) => {
  const driver = await baseConTurno(t, "sale-intent-limpio");

  assert.equal(readTraySnapshot(driver).saleIntent, null);

  const res = await vender(driver, "ORD-0001");
  assert.equal(res.status, 201);
  assert.equal(readTraySnapshot(driver).saleIntent, null);
});
