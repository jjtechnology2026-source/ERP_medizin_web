import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { checkIntegrity, backupBeforeMigrate, verifyBackupFile } from "./integrity.ts";
import { migrate } from "./migrate.ts";
import { orderParams } from "./test-fixtures.mjs";
import { writeFile } from "node:fs/promises";

// Integridad y respaldo de la base local (casos B7 y F3 de
// `odd/tasks/pos-offline-desktop.md`). La base se verifica al arrancar y se
// respalda antes de migrar: es lo unico que queda si el disco o el ejecutable
// fallan.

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

// B7: en una base sana el chequeo devuelve `ok` y el POS puede vender.
test("la verificacion de integridad acepta una base sana (B7)", async (t) => {
  const { driver } = await baseDePrueba(t, "integridad");

  assert.deepEqual(checkIntegrity(driver), { ok: true, details: ["ok"] });
});

// F3: antes de migrar se respalda; el respaldo es un archivo legible con los
// mismos datos, no una copia a medias del WAL.
test("el respaldo previo a migrar es una copia legible con los mismos datos (F3)", async (t) => {
  const { driver, dir } = await baseDePrueba(t, "respaldo");

  driver.transaction(() => {
    driver.run(INSERT_ORDER, orderParams("ORD-0001"));
    driver.run(INSERT_ORDER, orderParams("ORD-0002"));
  });

  const destino = join(dir, "respaldo-v1.db");
  backupBeforeMigrate(driver, 1, destino);

  const copia = await openSqliteDriver(destino);
  t.after(() => {
    try {
      copia.close();
    } catch {
      // la prueba ya la cerro
    }
  });

  const enCopia = copia.get("SELECT count(*) AS total FROM order_local");
  const enOriginal = driver.get("SELECT count(*) AS total FROM order_local");
  assert.equal(enCopia.total, 2);
  assert.equal(enCopia.total, enOriginal.total);
  assert.deepEqual(checkIntegrity(copia), { ok: true, details: ["ok"] });
});

// F3: el respaldo se verifica REABRIENDOLO antes de migrar. Un archivo que no
// abre o que no pasa `integrity_check` no es un respaldo.
test("el respaldo verificado se acepta y un archivo roto se rechaza (F3)", async (t) => {
  const { driver, dir } = await baseDePrueba(t, "verificar-respaldo");

  driver.transaction(() => {
    driver.run(INSERT_ORDER, orderParams("ORD-0001"));
  });

  const destino = join(dir, "respaldo-v1.db");
  backupBeforeMigrate(driver, 1, destino);

  assert.deepEqual(await verifyBackupFile(destino), { ok: true, details: ["ok"] });

  const roto = join(dir, "respaldo-roto.db");
  await writeFile(roto, "esto no es una base sqlite", "utf8");

  const verificacion = await verifyBackupFile(roto);
  assert.equal(verificacion.ok, false);
  assert.ok(verificacion.details.length > 0, "el motivo de la verificacion fallida viaja al llamador");
});
