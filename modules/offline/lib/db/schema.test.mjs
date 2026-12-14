import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { migrate } from "./migrate.ts";
import { orderParams } from "./test-fixtures.mjs";

// Esquema de la base local (S8 de `odd/tasks/pos-offline-desktop.md`). El POS no
// puede quedar con lineas de venta huerfanas: si la orden no existe, la linea no
// entra.

const INSERT_ORDER =
  "INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const INSERT_ORDER_ITEM =
  "INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)";

async function baseDePrueba(t) {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-esquema-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const driver = await openSqliteDriver(join(dir, "pos.db"));
  t.after(() => {
    try {
      driver.close();
    } catch {
      // la prueba ya la cerro
    }
  });

  migrate(driver);
  return driver;
}

test("una linea de orden sin su orden no entra: las claves foraneas se exigen (B1)", async (t) => {
  const driver = await baseDePrueba(t);

  driver.run(INSERT_ORDER, orderParams("ORD-0001"));

  assert.throws(() => {
    driver.run(INSERT_ORDER_ITEM, ["ORD-INEXISTENTE", "prod-1", "", 1, 500, 500]);
  }, /FOREIGN KEY/i);

  const lineas = driver.get("SELECT count(*) AS total FROM order_item_local");
  assert.equal(lineas.total, 0);

  // Con la orden real, la linea entra: el rechazo es por la clave, no por la tabla.
  driver.run(INSERT_ORDER_ITEM, ["ORD-0001", "prod-1", "", 1, 500, 500]);
  const conOrden = driver.get("SELECT count(*) AS total FROM order_item_local");
  assert.equal(conOrden.total, 1);
});
