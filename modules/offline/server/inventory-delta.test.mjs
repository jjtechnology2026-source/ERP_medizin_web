import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate } from "../lib/db/migrate.ts";
import { effectiveStock } from "../lib/repos/catalog.ts";
import { applyInventoryDelta, parseInventoryDelta } from "./inventory-delta.ts";

// Regla S5 y casos E3, E4 de `odd/tasks/pos-offline-desktop.md`: el delta por
// MQTT refresca el stock del cache local. Es notificacion: si el producto no
// esta en el cache o el delta es viejo, se descarta y el refresco HTTP lo
// corrige.

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-delta-"));
  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);
  driver.run(
    `INSERT INTO product_cache
       (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
     VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, 10, '2026-12-14T09:00:00Z', '2026-12-14T09:00:00Z', '2026-12-14T14:00:00Z')`,
  );

  return {
    driver,
    cerrar: () => {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("un delta bien formado se acepta", () => {
  const delta = parseInventoryDelta({
    product_id: "P-1",
    lote: "L-1",
    delta: -2,
    stock_after: 8,
    movimiento_id: "MOV-1",
    origen: "Venta",
    ts: "2026-12-14T10:00:00Z",
  });

  assert.equal(delta.productId, "P-1");
  assert.equal(delta.delta, -2);
  assert.equal(delta.stockAfter, 8);
  assert.equal(delta.origen, "Venta");
});

test("un delta incompleto o basura se descarta, no inventa stock", () => {
  assert.equal(parseInventoryDelta(null), null);
  assert.equal(parseInventoryDelta("hola"), null);
  assert.equal(parseInventoryDelta({ product_id: "P-1" }), null);
  assert.equal(
    parseInventoryDelta({ product_id: "P-1", stock_after: "8", ts: "x", origen: "Venta", delta: -1 }),
    null,
  );
});

test("el delta actualiza el stock del producto en el cache (E3)", async () => {
  const { driver, cerrar } = await base();

  try {
    const delta = parseInventoryDelta({
      product_id: "P-1",
      lote: "L-1",
      delta: -2,
      stock_after: 8,
      origen: "Venta",
      ts: "2026-12-14T10:00:00Z",
    });

    assert.deepEqual(applyInventoryDelta(driver, delta), { applied: true });

    const fila = driver.get("SELECT stock_server, stock_server_at FROM product_cache WHERE product_id = 'P-1'");
    assert.equal(fila.stock_server, 8);
    assert.equal(fila.stock_server_at, "2026-12-14T10:00:00Z");
  } finally {
    cerrar();
  }
});

// E3/S22: el backend publica `product_id` como `products:<clave>`; el catalogo
// local puede tener la clave pelada (o el codigo de barras). El delta tiene que
// aplicar igual y bajar el stock efectivo.
test("un delta con product_id 'products:<clave>' aplica sobre el producto cacheado (E3)", async () => {
  const { driver, cerrar } = await base();

  try {
    const delta = parseInventoryDelta({
      product_id: "products:P-1",
      lote: "L-1",
      delta: -2,
      stock_after: 8,
      origen: "Venta",
      ts: "2026-12-14T10:00:00Z",
    });

    assert.deepEqual(applyInventoryDelta(driver, delta), { applied: true });
    assert.equal(effectiveStock(driver, "P-1", "L-1"), 8);
  } finally {
    cerrar();
  }
});

test("un delta de un producto que el cache no conoce no crea nada", async () => {
  const { driver, cerrar } = await base();

  try {
    const delta = parseInventoryDelta({
      product_id: "P-999",
      lote: "",
      delta: -1,
      stock_after: 0,
      origen: "Venta",
      ts: "2026-12-14T10:00:00Z",
    });

    assert.deepEqual(applyInventoryDelta(driver, delta), {
      applied: false,
      reason: "unknown-product",
    });
  } finally {
    cerrar();
  }
});

test("un delta viejo no pisa un stock mas fresco (E4)", async () => {
  const { driver, cerrar } = await base();

  try {
    const viejo = parseInventoryDelta({
      product_id: "P-1",
      lote: "L-1",
      delta: -5,
      stock_after: 5,
      origen: "Venta",
      ts: "2026-12-14T08:00:00Z",
    });

    assert.deepEqual(applyInventoryDelta(driver, viejo), { applied: false, reason: "stale" });

    const fila = driver.get("SELECT stock_server FROM product_cache WHERE product_id = 'P-1'");
    assert.equal(fila.stock_server, 10);
  } finally {
    cerrar();
  }
});
