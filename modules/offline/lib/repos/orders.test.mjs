import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import { upsertProducts, effectiveStock } from "./catalog.ts";
import {
  createLocalOrder,
  countByStatus,
  getLocalOrder,
  listByStatus,
  setOrderStatus,
} from "./orders.ts";

// Venta local atomica (S2, S7 / casos B1, B9, D12 de
// `odd/tasks/pos-offline-desktop.md`). La unidad que se guarda es la venta
// completa: orden + lineas + caja + stock. Si una parte no entra, no entra nada.

function ordenBase(overrides = {}) {
  return {
    id: "ORD-0001",
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 1234,
    currency: "VES",
    rate: "36.5000",
    deviceTime: "2026-01-01T10:00:00.000Z",
    createdAt: "2026-01-01T10:00:00.000Z",
    payload: { id: "ORD-0001", total: 1234 },
    items: [{ productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 }],
    payments: [
      {
        metodo: "efectivo",
        moneda: "VES",
        montoOriginal: 1234,
        montoVes: 1234,
        tasa: "36.5000",
      },
    ],
    ...overrides,
  };
}

function producto(stockServer) {
  return {
    productId: "prod-1",
    pharmacyId: "farm-1",
    lote: "L1",
    barCode: "7590001",
    name: "Amoxicilina 500 mg",
    price: 617,
    basePrice: 500,
    stockServer,
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
  };
}

// B1: la venta se guarda completa y el stock efectivo descuenta lo vendido.
test("createLocalOrder guarda orden, lineas, caja y stock en una sola transaccion (B1)", async (t) => {
  const driver = await openBaseDePrueba(t, "orden-feliz");
  upsertProducts(driver, [producto(10)]);

  const guardada = createLocalOrder(driver, ordenBase());

  assert.equal(guardada.id, "ORD-0001");
  assert.equal(guardada.total, 1234);
  assert.equal(guardada.status, "pending");
  assert.equal(guardada.items.length, 1);
  assert.equal(guardada.items[0].qty, 2);

  const caja = driver.get("SELECT count(*) AS total FROM cash_movement_local");
  assert.equal(caja.total, 1, "el cobro entra al libro de caja del turno");

  const stock = driver.get("SELECT count(*) AS total FROM stock_movement_local");
  assert.equal(stock.total, 1, "el movimiento de stock local queda registrado");

  // El movimiento de stock se observa por la funcion publica que lo usa (S5).
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 8);
});

// B1: si una linea no entra (misma linea repetida), no queda NADA escrito.
test("si una linea falla no se escribe la orden ni la caja ni el stock (B1)", async (t) => {
  const driver = await openBaseDePrueba(t, "orden-rollback");
  upsertProducts(driver, [producto(10)]);

  assert.throws(
    () =>
      createLocalOrder(
        driver,
        ordenBase({
          items: [
            { productId: "prod-1", lote: "L1", qty: 1, price: 617, total: 617 },
            { productId: "prod-1", lote: "L1", qty: 1, price: 617, total: 617 },
          ],
        }),
      ),
    /UNIQUE|PRIMARY KEY/i,
  );

  for (const tabla of [
    "order_local",
    "order_item_local",
    "cash_movement_local",
    "stock_movement_local",
  ]) {
    const fila = driver.get(`SELECT count(*) AS total FROM ${tabla}`);
    assert.equal(fila.total, 0, `${tabla} tiene que quedar vacia`);
  }

  // Y el stock efectivo no se movio.
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 10);
});

// B9/S7: cerrar y reabrir la app (aqui: volver a leer) restaura la venta en el
// mismo punto, con sus lineas.
test("la orden guardada se recupera con sus lineas (B9)", async (t) => {
  const driver = await openBaseDePrueba(t, "orden-reabrir");
  createLocalOrder(driver, ordenBase());

  const recuperada = getLocalOrder(driver, "ORD-0001");
  assert.equal(recuperada.id, "ORD-0001");
  assert.equal(recuperada.deviceTime, "2026-01-01T10:00:00.000Z");
  assert.deepEqual(
    recuperada.items.map((item) => [item.productId, item.lote, item.qty, item.price, item.total]),
    [["prod-1", "L1", 2, 617, 1234]],
  );

  assert.equal(getLocalOrder(driver, "ORD-INEXISTENTE"), null);
});

// B9: el estado del turno se puede consultar y cambiar sin perder la venta.
test("setOrderStatus mueve el estado y listByStatus/countByStatus lo reflejan (B9)", async (t) => {
  const driver = await openBaseDePrueba(t, "orden-estados");
  createLocalOrder(driver, ordenBase({ id: "ORD-0001" }));
  createLocalOrder(driver, ordenBase({ id: "ORD-0002" }));

  assert.deepEqual(countByStatus(driver, "pending"), 2);

  setOrderStatus(driver, "ORD-0001", "syncing");
  setOrderStatus(driver, "ORD-0002", "synced", { serverTime: "2026-01-01T10:00:05.000Z" });

  assert.deepEqual(countByStatus(driver, "pending"), 0);
  assert.deepEqual(countByStatus(driver, "syncing"), 1);
  assert.deepEqual(countByStatus(driver, "synced"), 1);

  assert.deepEqual(listByStatus(driver, "syncing").map((orden) => orden.id), ["ORD-0001"]);
  assert.equal(getLocalOrder(driver, "ORD-0002").serverTime, "2026-01-01T10:00:05.000Z");
});

// Caso de borde propio: mover el estado de una orden que no existe es un bug, no
// un no-op silencioso.
test("setOrderStatus de una orden inexistente falla explicitamente", async (t) => {
  const driver = await openBaseDePrueba(t, "orden-inexistente");

  assert.throws(() => setOrderStatus(driver, "ORD-NO-EXISTE", "synced"), /no existe/i);
});

// S1: createLocalOrder tampoco acepta total ni pagos negativos por si otra ruta
// llama al repositorio directo.
test("createLocalOrder rechaza total o pagos negativos sin escribir nada (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "orders-negativos");
  for (const cambio of [
    { total: -1 },
    { payments: [{ metodo: "efectivo", moneda: "VES", montoOriginal: -10, montoVes: -10 }] },
  ]) {
    assert.throws(() => createLocalOrder(driver, ordenBase(cambio)), /negativo/i);
  }
  assert.equal(driver.get("SELECT count(*) AS t FROM order_local").t, 0);
  assert.equal(driver.get("SELECT count(*) AS t FROM cash_movement_local").t, 0);
});

