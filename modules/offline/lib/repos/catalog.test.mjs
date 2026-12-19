import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import {
  applyLocalSale,
  effectiveStock,
  findByBarcode,
  findByProductId,
  isCatalogFresh,
  markSynced,
  upsertProducts,
} from "./catalog.ts";

// Inventario local (S5, S11 / casos D7, D8, E1, E2 de
// `odd/tasks/pos-offline-desktop.md`). Lo que se muestra como stock es el
// snapshot del servidor MENOS lo que ya se vendio localmente y todavia no volvio:
// si no se resta, se vende dos veces el mismo frasco (§6.1).

function producto(overrides = {}) {
  return {
    productId: "prod-1",
    pharmacyId: "farm-1",
    lote: "L1",
    barCode: "7590001",
    name: "Amoxicilina 500 mg",
    price: 617,
    basePrice: 500,
    stockServer: 10,
    stockServerAt: "2026-01-01T09:00:00.000Z",
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
    ...overrides,
  };
}

// S5: stock efectivo = snapshot del servidor menos ventas locales pendientes.
test("effectiveStock resta las ventas locales pendientes (S5, E1)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-stock");
  upsertProducts(driver, [producto()]);

  assert.equal(effectiveStock(driver, "prod-1", "L1"), 10);

  applyLocalSale(driver, {
    productId: "prod-1",
    lote: "L1",
    qty: 3,
    orderId: "ORD-0001",
    now: "2026-01-01T10:00:00.000Z",
  });

  assert.equal(effectiveStock(driver, "prod-1", "L1"), 7);

  // Con orderId el movimiento es idempotente: el reintento no resta dos veces.
  applyLocalSale(driver, {
    productId: "prod-1",
    lote: "L1",
    qty: 3,
    orderId: "ORD-0001",
    now: "2026-01-01T10:00:00.000Z",
  });
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 7);

  // Otro lote no se ve afectado.
  assert.equal(effectiveStock(driver, "prod-1", "L2"), 0);
});

// S5/S11: la sobreventa local NO se recorta a cero. El negativo es el dato que el
// cierre necesita ver; esconderlo es lo que rompe el conteo.
test("effectiveStock devuelve el negativo real y nunca lo recorta (S5, S11)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-negativo");
  upsertProducts(driver, [producto({ stockServer: 1 })]);

  applyLocalSale(driver, { productId: "prod-1", lote: "L1", qty: 3, orderId: "ORD-0001" });

  assert.equal(effectiveStock(driver, "prod-1", "L1"), -2);
});

// S5: cuando el movimiento ya volvio al backend, el snapshot manda otra vez y no
// se resta dos veces.
test("markSynced deja de restar los movimientos ya confirmados (S5)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-sincronizado");
  upsertProducts(driver, [producto()]);
  applyLocalSale(driver, { productId: "prod-1", lote: "L1", qty: 4, orderId: "ORD-0001" });

  assert.equal(effectiveStock(driver, "prod-1", "L1"), 6);

  const marcados = markSynced(driver, "prod-1", "L1", { now: "2026-01-01T11:00:00.000Z" });
  assert.equal(marcados, 1);
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 10);

  // Volver a marcar no encuentra nada pendiente.
  assert.equal(markSynced(driver, "prod-1", "L1", { now: "2026-01-01T11:00:00.000Z" }), 0);
});

// D8: un producto que no esta en el cache local tiene stock efectivo 0, y el POS
// lo distingue de "existe y hay 0" con findByProductId (que devuelve vacio).
test("un producto no cacheado da stock efectivo 0 y no aparece en la busqueda (D8)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-ausente");

  assert.equal(effectiveStock(driver, "prod-fantasma", ""), 0);
  assert.deepEqual(findByProductId(driver, "prod-fantasma"), []);
  assert.deepEqual(findByBarcode(driver, "0000000"), []);
});

// S5: el batch de catalogo entra en una sola transaccion y busca por codigo.
test("upsertProducts guarda el batch y findByBarcode encuentra los lotes (S5)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-batch");

  const escritos = upsertProducts(driver, [
    producto({ lote: "L1", stockServer: 4 }),
    producto({ lote: "L2", stockServer: 6 }),
    producto({ productId: "prod-2", lote: "", barCode: "7590002", name: "Ibuprofeno", stockServer: 1 }),
  ]);

  assert.equal(escritos, 3);
  assert.deepEqual(
    findByBarcode(driver, "7590001").map((fila) => [fila.lote, fila.stockServer]),
    [
      ["L1", 4],
      ["L2", 6],
    ],
  );
  assert.deepEqual(findByProductId(driver, "prod-2").map((fila) => fila.name), ["Ibuprofeno"]);

  // Reenviar el mismo batch actualiza el snapshot, no duplica filas.
  upsertProducts(driver, [producto({ lote: "L1", stockServer: 9 })]);
  assert.equal(findByProductId(driver, "prod-1").length, 2);
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 9);
});

// S5: un lote con precio no entero (dinero en unidades menores) se rechaza entero:
// el batch no se guarda a medias.
test("upsertProducts rechaza dinero no entero y no guarda nada (S5)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-precio");

  assert.throws(
    () =>
      upsertProducts(driver, [
        producto({ lote: "L1" }),
        producto({ lote: "L2", price: 617.5 }),
      ]),
    /entero/i,
  );

  assert.deepEqual(findByProductId(driver, "prod-1"), []);
});

// §6.1: la frescura del cache vence por la fecha del servidor (ttl_at) o por la
// ventana pedida (ttlMs desde synced_at), lo que llegue primero.
test("isCatalogFresh vence con ttl_at o con la ventana pedida (S5)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-ttl");
  upsertProducts(driver, [producto({ stockServer: 3 })]);
  const fila = findByProductId(driver, "prod-1")[0];

  assert.equal(isCatalogFresh(fila, "2026-01-01T09:04:59.000Z", 300_000), true);
  assert.equal(isCatalogFresh(fila, "2026-01-01T09:05:00.000Z", 300_000), false);
  // Ventana mas corta que el ttl_at del servidor: manda la ventana.
  assert.equal(isCatalogFresh(fila, "2026-01-01T09:02:00.000Z", 60_000), false);
  // Sin fila no hay frescura que valga.
  assert.equal(isCatalogFresh(null, "2026-01-01T09:00:00.000Z", 300_000), false);
});

// S23/D7: la marca de controlado viaja al cache y por defecto queda nula (se
// bloquea solo cuando el backend la declara true).
test("upsertProducts guarda la marca de controlado por producto y lote (S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalogo-controlado");
  upsertProducts(driver, [
    producto({ productId: "prod-ctl", lote: "L1", controlled: true }),
    producto({ productId: "prod-sin", lote: "L1" }),
  ]);

  assert.equal(findByProductId(driver, "prod-ctl")[0].controlled, true);
  assert.equal(findByProductId(driver, "prod-sin")[0].controlled, null);
});
