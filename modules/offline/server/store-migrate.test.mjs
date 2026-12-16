import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { checkIntegrity } from "../lib/db/integrity.ts";
import { latestSchemaVersion, migrate } from "../lib/db/migrate.ts";
import { MIGRATIONS } from "../lib/db/schema.ts";
import { describeStorageFailure } from "../lib/db/failures.ts";
import { orderParams } from "../lib/db/test-fixtures.mjs";
import {
  OFFLINE_DB_PATH_ENV,
  checkWriteAllowed,
  getOfflineDriver,
  offlineReadOnly,
  resetOfflineStoreForTests,
} from "./store.ts";

// Migracion con respaldo verificado (caso F3) y rollback bloqueado (caso F4) de
// `odd/tasks/pos-offline-desktop.md`.
//
// Antes de migrar se hace un respaldo consistente y se VERIFICA (se reabre y se
// corre `integrity_check`); si el respaldo falla, la migracion no se ejecuta; si
// la migracion falla despues de un respaldo verificado, se restaura el respaldo y
// el failure se informa con su codigo. Una base mas nueva que la aplicacion se
// rechaza con su propia respuesta, no con el 500 generico.

const INSERT_ORDER =
  "INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** Base temporal con el esquema en la version pedida y una venta guardada. */
async function baseEnVersion(dir, version) {
  const path = join(dir, "pos.db");
  const driver = await openSqliteDriver(path);
  const hasta = MIGRATIONS.filter((m) => m.version <= version);
  migrate(driver, hasta);
  driver.transaction(() => {
    driver.run(INSERT_ORDER, orderParams("ORD-0001"));
  });
  driver.close();
  return path;
}

function conRuta(t, path) {
  const previo = process.env[OFFLINE_DB_PATH_ENV];
  process.env[OFFLINE_DB_PATH_ENV] = path;

  t.after(async () => {
    resetOfflineStoreForTests();

    if (previo === undefined) {
      delete process.env[OFFLINE_DB_PATH_ENV];
    } else {
      process.env[OFFLINE_DB_PATH_ENV] = previo;
    }
  });
}

async function directorio(t) {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-store-migrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function motivoDe(error) {
  return error instanceof Error ? error.message : String(error);
}

// F3: el respaldo existe, es legible y tiene los datos de la version anterior.
test("antes de migrar se guarda y verifica el respaldo y despues migra (F3)", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, 1);
  conRuta(t, path);

  const driver = await getOfflineDriver();

  const version = driver.get("SELECT value FROM meta WHERE key = 'schema_version'");
  assert.equal(version.value, String(latestSchemaVersion()));

  const backup = `${path}.v1.bak`;
  assert.equal(existsSync(backup), true, "el respaldo de la version previa queda en disco");

  const copia = await openSqliteDriver(backup);
  try {
    assert.deepEqual(checkIntegrity(copia), { ok: true, details: ["ok"] }, "el respaldo se verifica");
    const enCopia = copia.get("SELECT value FROM meta WHERE key = 'schema_version'");
    assert.equal(enCopia.value, "1");
    const ordenes = copia.get("SELECT count(*) AS total FROM order_local");
    assert.equal(ordenes.total, 1);
  } finally {
    copia.close();
  }

  const orden = driver.get("SELECT count(*) AS total FROM order_local");
  assert.equal(orden.total, 1, "la migracion conserva los datos");
});

// F3: un respaldo que no se puede escribir aborta la migracion con codigo y
// mensaje; nada de "sigue y que quede en el log".
test("si el respaldo falla la migracion no corre y el error es explicito (F3)", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, 1);
  conRuta(t, path);

  // `VACUUM INTO` no sobrescribe: un respaldo previo con ese nombre hace fallar
  // la copia sin tocar la base.
  await writeFile(`${path}.v1.bak`, "respaldo-ocupado", "utf8");

  let capturado = null;
  await assert.rejects(
    () => getOfflineDriver(),
    (error) => {
      capturado = error;
      assert.equal(error.code, "DB_BACKUP_FAILED");
      assert.match(motivoDe(error), /respaldo/i);
      assert.match(motivoDe(error), /no se ejecutó/i);
      return true;
    },
  );

  const respuesta = describeStorageFailure(capturado);
  assert.equal(respuesta.status, 503);
  assert.equal(respuesta.body.code, "DB_BACKUP_FAILED");
  assert.equal(respuesta.body.offline, true);
  assert.equal(respuesta.body.message, motivoDe(capturado));

  // La base quedo en la version anterior: la migracion no se ejecuto.
  resetOfflineStoreForTests();
  const directo = await openSqliteDriver(path);
  try {
    const version = directo.get("SELECT value FROM meta WHERE key = 'schema_version'");
    assert.equal(version.value, "1");
    const columnas = directo
      .all("PRAGMA table_info(product_cache)")
      .map((fila) => fila.name);
    assert.equal(columnas.includes("counted_at"), false, "la migracion 2 no corrio");
    const ordenes = directo.get("SELECT count(*) AS total FROM order_local");
    assert.equal(ordenes.total, 1);
  } finally {
    directo.close();
  }
});

// F3: con el respaldo verificado, una migracion que falla restaura la base y
// avisa; no se queda a medio migrar.
test("si la migracion falla se restaura el respaldo verificado y se informa (F3)", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, 1);

  // Sabotaje para que la migracion 4 falle: la columna ya existe.
  const sabotaje = await openSqliteDriver(path);
  sabotaje.exec("ALTER TABLE product_cache ADD COLUMN controlled INTEGER");
  sabotaje.close();

  conRuta(t, path);

  let capturado = null;
  await assert.rejects(
    () => getOfflineDriver(),
    (error) => {
      capturado = error;
      assert.equal(error.code, "DB_MIGRATION_FAILED");
      assert.match(motivoDe(error), /respaldo/i);
      assert.match(motivoDe(error), /restaur/i);
      return true;
    },
  );

  const respuesta = describeStorageFailure(capturado);
  assert.equal(respuesta.status, 503);
  assert.equal(respuesta.body.code, "DB_MIGRATION_FAILED");

  // La base volvio a la version 1: ni la 2 ni la 3 quedaron aplicadas.
  resetOfflineStoreForTests();
  const directo = await openSqliteDriver(path);
  try {
    const version = directo.get("SELECT value FROM meta WHERE key = 'schema_version'");
    assert.equal(version.value, "1", "la base restaurada esta en la version previa");
    const columnas = directo
      .all("PRAGMA table_info(product_cache)")
      .map((fila) => fila.name);
    assert.equal(columnas.includes("counted_at"), false, "la migracion 2 se revirtio con el respaldo");
    const tablas = directo
      .all("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((fila) => fila.name);
    assert.equal(tablas.includes("pin_attempt"), false, "la migracion 3 se revirtio con el respaldo");
    const ordenes = directo.get("SELECT count(*) AS total FROM order_local");
    assert.equal(ordenes.total, 1, "los datos del turno siguen ahi");
  } finally {
    directo.close();
  }
});

// F4: una base mas nueva que la aplicacion se rechaza con su propia respuesta.
test("una base mas nueva que la aplicacion responde SCHEMA_DOWNGRADE explicito (F4)", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, 4);

  const nueva = await openSqliteDriver(path);
  nueva.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
  nueva.close();

  conRuta(t, path);

  let capturado = null;
  await assert.rejects(
    () => getOfflineDriver(),
    (error) => {
      capturado = error;
      assert.equal(error.code, "SCHEMA_DOWNGRADE");
      assert.match(motivoDe(error), /version de esquema 99/);
      return true;
    },
  );

  const respuesta = describeStorageFailure(capturado);
  assert.deepEqual(respuesta.body, {
    success: false,
    offline: true,
    code: "SCHEMA_DOWNGRADE",
    message: motivoDe(capturado),
  });
  assert.equal(respuesta.status, 503);

  // No se toco nada: ni migracion ni respaldo nuevo.
  assert.equal(existsSync(`${path}.v99.bak`), false);
  resetOfflineStoreForTests();
  const directo = await openSqliteDriver(path);
  try {
    const version = directo.get("SELECT value FROM meta WHERE key = 'schema_version'");
    assert.equal(version.value, "99");
  } finally {
    directo.close();
  }
});

// PRESERVE: una base al dia abre sin respaldo nuevo y se puede escribir.
test("una base al dia abre sin respaldo nuevo y sin modo solo lectura", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, latestSchemaVersion());
  conRuta(t, path);

  const driver = await getOfflineDriver();

  assert.equal(offlineReadOnly(), null);
  assert.equal(checkWriteAllowed(), null);
  assert.equal(existsSync(`${path}.v${latestSchemaVersion()}.bak`), false);
  const ordenes = driver.get("SELECT count(*) AS total FROM order_local");
  assert.equal(ordenes.total, 1);
});

// F3/S1: tras restaurar el respaldo por una migracion fallida, el proximo intento
// no puede quedar trabado con DB_BACKUP_FAILED por el .bak que dejo el restore.
test("tras restaurar respaldo se puede reintentar la migracion sin DB_BACKUP_FAILED (F3, S1)", async (t) => {
  const dir = await directorio(t);
  const path = await baseEnVersion(dir, 1);
  const sabotaje = await openSqliteDriver(path);
  sabotaje.exec("ALTER TABLE product_cache ADD COLUMN controlled INTEGER");
  sabotaje.close();
  conRuta(t, path);

  await assert.rejects(
    () => getOfflineDriver(),
    (error) => {
      assert.equal(error.code, "DB_MIGRATION_FAILED");
      return true;
    },
  );

  resetOfflineStoreForTests();
  await assert.rejects(
    () => getOfflineDriver(),
    (error) => {
      assert.equal(error.code, "DB_MIGRATION_FAILED");
      assert.notEqual(error.code, "DB_BACKUP_FAILED");
      return true;
    },
  );
  resetOfflineStoreForTests();
});

