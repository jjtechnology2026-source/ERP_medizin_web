import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { migrate } from "./migrate.ts";
import { orderParams } from "./test-fixtures.mjs";

// Nucleo de persistencia del POS offline (S7, S8 / caso B1 de
// `odd/tasks/pos-offline-desktop.md`). El driver envuelve `node:sqlite`: lo que se
// prueba es exactamente lo que el POS necesita para no perder el turno cuando se
// va la luz.

const INSERT_ORDER =
  "INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

async function baseDePrueba(t, label) {
  const dir = await mkdtemp(join(tmpdir(), `pos-offline-${label}-`));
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
  return { driver, dir };
}

// B1: un corte de luz a mitad del guardado local no deja media venta escrita.
test("una transaccion que falla no deja la venta a medias (B1)", async (t) => {
  const { driver } = await baseDePrueba(t, "rollback");

  assert.throws(() => {
    driver.transaction(() => {
      driver.run(INSERT_ORDER, orderParams("ORD-0001"));
      throw new Error("corte de luz simulado");
    });
  }, /corte de luz simulado/);

  const row = driver.get("SELECT count(*) AS total FROM order_local");
  assert.equal(row.total, 0);
});

// B1: WAL + synchronous FULL es lo que hace la escritura atomica y durable.
test("la base queda en WAL con synchronous FULL (B1)", async (t) => {
  const { driver } = await baseDePrueba(t, "pragmas");

  assert.equal(driver.pragma("journal_mode"), "wal");
  assert.equal(driver.pragma("synchronous"), 2);
});
