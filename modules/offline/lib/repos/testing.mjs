// Utilidad compartida por las pruebas de los repositorios locales y del motor de
// outbox. No acaba en `.test.mjs`, asi que el runner no lo trata como prueba: solo
// abre una base temporal con el esquema ya migrado.
//
// El estado de la prueba vive fuera del worktree (`mkdtemp` en el directorio
// temporal del sistema) para no dejar archivos SQLite dentro del repositorio.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../db/driver.ts";
import { migrate } from "../db/migrate.ts";

export async function openBaseDePrueba(t, etiqueta = "repos") {
  const dir = await mkdtemp(join(tmpdir(), `pos-offline-${etiqueta}-`));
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
