// Base local del POS offline: una sola apertura por proceso (S7, S8 / casos B1,
// B3, B7, B9 de `odd/tasks/pos-offline-desktop.md`).
//
// El sidecar de escritorio abre el SQLite y lo deja abierto todo el turno: es el
// UNICO escritor (§4.2). Por eso la apertura se memoiza en una promesa de modulo y
// no se crea una conexion por request.
//
// Este archivo no lo importa nunca la web: la ruta offline responde 404 antes
// (G1) y el import es dinamico detras de la capacidad (G4). `node:sqlite` entra
// dentro del driver por `import()` dinamico, asi que tampoco aparece en el bundle.
//
// Migrar al abrir es parte del contrato de arranque: si la base es mas nueva que
// esta aplicacion, `migrate` lanza `SchemaDowngradeError` y el arranque se bloquea
// sin tocar nada (F4), en vez de operar contra un esquema que no entiende.

import type { SqlDriver } from "../lib/db/driver.ts";
import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate, readSchemaVersion } from "../lib/db/migrate.ts";
import { backupBeforeMigrate } from "../lib/db/integrity.ts";

/** Variable de entorno con la ruta del archivo SQLite de la terminal. */
export const OFFLINE_DB_PATH_ENV = "OFFLINE_DB_PATH";

/** Apertura en curso o ya hecha. `null` = todavia no se intento. */
let driverPromise: Promise<SqlDriver> | null = null;

/**
 * Base local del POS, abierta una sola vez por proceso.
 *
 * Si la apertura falla, la promesa se descarta y el proximo intento vuelve a
 * probar: una ruta mal configurada no puede dejar la terminal sin base hasta que
 * alguien reinicie el proceso.
 */
export function getOfflineDriver(): Promise<SqlDriver> {
  if (driverPromise === null) {
    driverPromise = openOfflineDriver().catch((error: unknown) => {
      driverPromise = null;
      throw error;
    });
  }

  return driverPromise;
}

async function openOfflineDriver(): Promise<SqlDriver> {
  const path = (process.env[OFFLINE_DB_PATH_ENV] ?? "").trim();

  if (path === "") {
    throw new Error(
      `Falta ${OFFLINE_DB_PATH_ENV}: el modo offline necesita la ruta del archivo SQLite de la terminal ` +
        "(por ejemplo %APPDATA%/POS/pos.db). Sin base local no se puede vender sin internet.",
    );
  }

  const driver = await openSqliteDriver(path);

  // Aplica lo pendiente y bloquea si la base es de una version mas nueva (F4).
  // F3: antes de migrar se guarda una copia legible del turno. Solo cuando hay
  // algo que migrar (la version guardada es menor que la mas nueva) y nunca
  // sobreescribiendo un backup previo: el archivo lleva la version de origen.
  const versionPrevia = readSchemaVersion(driver);

  if (versionPrevia > 0) {
    const destino = `${path}.v${versionPrevia}.bak`;
    try {
      backupBeforeMigrate(driver, versionPrevia, destino);
    } catch {
      // Si la copia falla no se bloquea el arranque: la migracion sigue y el
      // error queda en el log del sidecar.
    }
  }

  migrate(driver);

  return driver;
}
