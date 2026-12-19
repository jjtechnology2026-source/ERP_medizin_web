import test from "node:test";
import assert from "node:assert/strict";

import { DISK_FULL_MESSAGE } from "../lib/db/disk.ts";
import { upsertProducts } from "../lib/repos/catalog.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";

// La escritura local puede fallar por falta de espacio aunque el chequeo previo
// haya pasado (otra cosa lleno el disco entre medio): SQLITE_FULL/ENOSPC se
// traduce al mismo codigo explicito DISK_FULL y la transaccion no deja nada a
// medias (caso B8 de `odd/tasks/pos-offline-desktop.md`).

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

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
    params: { sesion_caja_id: "ses-1" },
    body: [modeloOrden()],
    ...overrides,
  };
}

/** Envuelve el driver real para que una escritura concreta falle por disco lleno. */
function driverConFalloDeEspacio(base, patronSql) {
  return {
    fieldKey: base.fieldKey,
    exec: (sql) => base.exec(sql),
    run: (sql, params) => {
      if (patronSql.test(sql)) {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      return base.run(sql, params);
    },
    all: (sql, params) => base.all(sql, params),
    get: (sql, params) => base.get(sql, params),
    transaction: (fn) => base.transaction(fn),
    close: () => base.close(),
    pragma: (name) => base.pragma(name),
  };
}

function estadoVenta(driver) {
  return {
    ordenes: driver.get("SELECT count(*) AS total FROM order_local").total,
    outbox: driver.get("SELECT count(*) AS total FROM outbox").total,
    stock: driver.get("SELECT count(*) AS total FROM stock_movement_local").total,
    caja: driver.get("SELECT count(*) AS total FROM cash_movement_local").total,
  };
}

test("un SQLITE_FULL al guardar la venta responde DISK_FULL sin nada a medias (B8)", async (t) => {
  const base = await openBaseDePrueba(t, "dispatch-disk-full-orden");
  upsertProducts(base, [producto("prod-1", "7590001", "L1", 10)]);
  const driver = driverConFalloDeEspacio(base, /INSERT INTO order_local/i);

  const res = await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/insertorder" }),
  );

  assert.equal(res.status, 507);
  assert.deepEqual(res.body, {
    success: false,
    offline: true,
    code: "DISK_FULL",
    message: DISK_FULL_MESSAGE,
  });
  assert.deepEqual(estadoVenta(base), { ordenes: 0, outbox: 0, stock: 0, caja: 0 });
});

test("un ENOSPC al encolar la venta revierte la orden completa (B8)", async (t) => {
  const base = await openBaseDePrueba(t, "dispatch-disk-full-outbox");
  upsertProducts(base, [producto("prod-1", "7590001", "L1", 10)]);
  const driver = driverConFalloDeEspacio(base, /INSERT INTO outbox/i);

  const res = await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/orders/local" }),
  );

  assert.equal(res.status, 507);
  assert.equal(res.body.code, "DISK_FULL");
  assert.deepEqual(
    estadoVenta(base),
    { ordenes: 0, outbox: 0, stock: 0, caja: 0 },
    "la venta y su cola se guardan juntas o no se guarda nada",
  );
});

// PRESERVE: con espacio la misma venta se guarda igual que siempre.
test("con espacio la misma venta se guarda local (B8)", async (t) => {
  const base = await openBaseDePrueba(t, "dispatch-disk-sano");
  upsertProducts(base, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(base, { path: "/admin/Orders/insertorder" }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.orderId, "ORD-0001");
  assert.equal(estadoVenta(base).outbox, 1);
});
