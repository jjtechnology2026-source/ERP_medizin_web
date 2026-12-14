import test from "node:test";

const ESQUEMA_ACTUAL = 3;
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { MIGRATIONS } from "./schema.ts";
import { migrate } from "./migrate.ts";

// Migraciones de la base local (casos F3, F4 y B1 de
// `odd/tasks/pos-offline-desktop.md`). El sidecar llama a `migrate()` en cada
// arranque, asi que tiene que ser idempotente y no puede reventar una base sana.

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

  return driver;
}

// Cada arranque vuelve a llamar a `migrate()`: la segunda vez no aplica nada.
test("correr las migraciones dos veces no vuelve a aplicar nada", async (t) => {
  const driver = await baseDePrueba(t, "idempotente");

  const primera = migrate(driver);
  assert.deepEqual(primera, {
    from: 0,
    to: ESQUEMA_ACTUAL,
    applied: MIGRATIONS.map((m) => `${m.version}_${m.name}`),
  });

  const segunda = migrate(driver);
  assert.deepEqual(segunda, { from: ESQUEMA_ACTUAL, to: ESQUEMA_ACTUAL, applied: [] });
});
