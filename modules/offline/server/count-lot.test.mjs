import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { COUNT_PATH } from "../lib/gate.ts";
import { markLotCountedRequest } from "./count-lot.ts";
import { readTraySnapshot } from "./status.ts";

// S11/S25: la ruta local de conteo fisico de un lote negativo es la unica
// accion que libera el bloqueo de cierre. Se prueba contra SQLite real:
// producto/lote de la orden, marca `counted_at` y caida del contador.

const NOW = "2026-12-14T11:00:00.000Z";

async function baseConNegativo(t, etiqueta = "count-lot") {
  const driver = await openBaseDePrueba(t, etiqueta);
  driver.run(
    `INSERT INTO product_cache
       (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
     VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, -2, '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-14T14:00:00Z')`,
  );
  driver.run(
    `INSERT INTO order_local
       (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at, negative_stock)
     VALUES ('ORD-NEG', 'SES-1', 'AGT-1', 100, 'USD', '36.50',
       '2026-12-14T10:00:00Z', 'pending', '{}', '2026-12-14T10:00:00Z', 1)`,
  );
  driver.run(
    `INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total)
     VALUES ('ORD-NEG', 'P-1', 'L-1', 1, 100, 100)`,
  );
  return driver;
}

test("la ruta local de conteo marca el lote y baja el contador del cierre (S11)", async (t) => {
  const driver = await baseConNegativo(t);

  assert.equal(COUNT_PATH, "/offline/count");
  const antes = readTraySnapshot(driver);
  assert.equal(antes.counts.uncountedNegatives, 1);
  assert.deepEqual(antes.uncountedLots, [
    { productId: "P-1", lote: "L-1", orderId: "ORD-NEG" },
  ]);

  const res = markLotCountedRequest(driver, { productId: "P-1", lote: "L-1" }, NOW);

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, offline: true, data: { counted: true } });
  const fila = driver.get(
    "SELECT counted_at AS countedAt FROM product_cache WHERE product_id = 'P-1' AND lote = 'L-1'",
  );
  assert.equal(fila.countedAt, NOW);

  const despues = readTraySnapshot(driver);
  assert.equal(despues.counts.uncountedNegatives, 0);
  assert.deepEqual(despues.uncountedLots, []);
});

test("sin producto la ruta de conteo rechaza sin tocar la base (S11)", async (t) => {
  const driver = await baseConNegativo(t, "count-lot-invalido");
  const antes = readTraySnapshot(driver);

  const res = markLotCountedRequest(driver, { lote: "L-1" }, NOW);

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.offline, true);
  assert.match(res.body.message, /producto/i);
  const despues = readTraySnapshot(driver);
  assert.equal(despues.counts.uncountedNegatives, antes.counts.uncountedNegatives);
  assert.deepEqual(despues.uncountedLots, antes.uncountedLots);
  const fila = driver.get(
    "SELECT counted_at AS countedAt FROM product_cache WHERE product_id = 'P-1' AND lote = 'L-1'",
  );
  assert.equal(fila.countedAt, null);
});

test("un lote inexistente responde counted false sin inventar fila (S11)", async (t) => {
  const driver = await baseConNegativo(t, "count-lot-inexistente");

  const res = markLotCountedRequest(driver, { productId: "P-9", lote: "L-9" }, NOW);

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, offline: true, data: { counted: false } });
});
