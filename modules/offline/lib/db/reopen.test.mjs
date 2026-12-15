import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { latestSchemaVersion, migrate, SchemaDowngradeError } from "./migrate.ts";

// Casos B9/S7 y F4 de `odd/tasks/pos-offline-desktop.md`: cerrar la app sin
// internet y volver a abrirla conserva el turno; y un ejecutable viejo NUNCA toca
// una base mas nueva.

const INSERT_ORDER =
  "INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

async function baseDePrueba(t, label) {
  const dir = await mkdtemp(join(tmpdir(), `pos-offline-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "pos.db") };
}

function cerrar(driver) {
  try {
    driver.close();
  } catch {
    // ya estaba cerrada
  }
}

function orderParams(id) {
  return [
    id,
    "ses-1",
    "agente-1",
    1234,
    "VES",
    "36.5000",
    "2026-01-01T10:00:00.000Z",
    "pending",
    "{}",
    "2026-01-01T10:00:00.000Z",
  ];
}

// B9/S7: se cierra la app sin internet a mitad del turno y al reabrirla el turno
// sigue en el mismo punto, sin volver a migrar.
test("cerrar y reabrir la app conserva la orden guardada (B9, S7)", async (t) => {
  const { file } = await baseDePrueba(t, "reopen");

  const primera = await openSqliteDriver(file);
  migrate(primera);
  primera.transaction(() => {
    primera.run(INSERT_ORDER, orderParams("ORD-0001"));
  });
  cerrar(primera);

  const segunda = await openSqliteDriver(file);
  t.after(() => cerrar(segunda));

  // `node:sqlite` devuelve filas con prototipo nulo: se comparan los campos, no el objeto.
  const guardada = segunda.get("SELECT id, total FROM order_local WHERE id = ?", ["ORD-0001"]);
  assert.equal(guardada.id, "ORD-0001");
  assert.equal(guardada.total, 1234);

  const segundaCorrida = migrate(segunda);
  const version = latestSchemaVersion();
  assert.deepEqual(segundaCorrida, { from: version, to: version, applied: [] });
});

// F4: rollback a una version mas vieja que la base local. Se bloquea y la base
// queda exactamente como estaba.
test("una base mas nueva que la aplicacion se bloquea sin tocarse (F4)", async (t) => {
  const { file } = await baseDePrueba(t, "downgrade");

  const driver = await openSqliteDriver(file);
  t.after(() => cerrar(driver));
  migrate(driver);

  driver.run(
    "INSERT INTO meta (key, value) VALUES ('schema_version', '99') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  driver.run(
    "INSERT INTO terminal (id, pharmacy_id, group_id, caja_id, fiscal_serie, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ["term-1", "farm-1", "grupo-1", "caja-1", "00-1", "2026-01-01T10:00:00.000Z"],
  );

  let error;
  try {
    migrate(driver);
  } catch (caught) {
    error = caught;
  }

  assert.ok(
    error instanceof SchemaDowngradeError,
    `se esperaba SchemaDowngradeError y llego ${error}`,
  );
  assert.match(error.message, /99/);
  assert.match(error.message, new RegExp(String(latestSchemaVersion())));

  const version = driver.get("SELECT value FROM meta WHERE key = 'schema_version'");
  assert.equal(version.value, "99");

  const terminales = driver.get("SELECT count(*) AS total FROM terminal");
  assert.equal(terminales.total, 1);
});
