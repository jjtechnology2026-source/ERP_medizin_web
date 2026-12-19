// Integridad y respaldo de la base local del POS offline (casos B7 y F3 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Al arrancar el sidecar se verifica la base; si `integrity_check` no devuelve
// `ok`, el POS entra en modo solo lectura y restaura el respaldo (B7). Antes de
// cualquier migracion se hace un respaldo, y si la migracion falla se vuelve a
// ese archivo (F3).

import { copyFileSync } from "node:fs";

import type { SqlDriver } from "./driver.ts";
import { openSqliteDriver } from "./driver.ts";

export interface IntegrityReport {
  ok: boolean;
  details: string[];
}

/**
 * `PRAGMA integrity_check`: recorre la base completa y devuelve `ok` cuando esta
 * sana, o la lista de problemas encontrados.
 *
 * Si el archivo esta tan roto que el pragma lanza, eso tambien es "no esta sano":
 * se devuelve el error como detalle en lugar de propagarlo, para que el arranque
 * pueda avisar y entrar en solo lectura (B7).
 */
export function checkIntegrity(driver: SqlDriver): IntegrityReport {
  try {
    const rows = driver.all<Record<string, unknown>>("PRAGMA integrity_check");
    const details = rows.map((row) => {
      const values = Object.values(row);
      return values.length > 0 ? String(values[0]) : "";
    });

    return {
      ok: details.length === 1 && details[0] === "ok",
      details,
    };
  } catch (error) {
    return {
      ok: false,
      details: [error instanceof Error ? error.message : String(error)],
    };
  }
}

/**
 * Respaldo consistente antes de migrar, con `VACUUM INTO`.
 *
 * A diferencia de copiar el archivo a mano, `VACUUM INTO` escribe un archivo
 * nuevo y consistente aunque la base este en WAL con paginas pendientes.
 *
 * El llamador elige la ruta y se encarga de que no exista: `VACUUM INTO` falla si
 * el destino ya esta creado, y sobrescribir un respaldo bueno no es aceptable. El
 * sidecar arma la ruta con la fecha y la version de origen.
 *
 * `VACUUM INTO` no copia el WAL, asi que el respaldo ya trae los datos
 * consolidados. Quien necesita verificar el resultado vuelve a abrir el archivo
 * con `openSqliteDriver` y le pasa `checkIntegrity`.
 */
export function backupBeforeMigrate(
  driver: SqlDriver,
  fromVersion: number,
  targetPath: string,
): void {
  if (targetPath.trim() === "") {
    throw new Error("backupBeforeMigrate necesita una ruta destino");
  }

  // `PRAGMA`/`VACUUM` no admiten parametros ligados: se comilla a mano.
  const quotedPath = targetPath.replace(/'/g, "''");

  try {
    driver.exec(`VACUUM INTO '${quotedPath}'`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `No se pudo respaldar la base local (version ${fromVersion}) en ${targetPath}: ${reason}`,
    );
  }
}

/**
 * Verifica el respaldo recien escrito (F3): lo vuelve a abrir con el driver real
 * y le corre `integrity_check`. Un respaldo que no se puede leer no es un
 * respaldo, y migrar encima de el deja la terminal sin red de seguridad.
 *
 * No lanza: un archivo roto se reporta como `ok: false` con el motivo.
 */
export async function verifyBackupFile(targetPath: string): Promise<IntegrityReport> {
  try {
    const copia = await openSqliteDriver(targetPath);

    try {
      return checkIntegrity(copia);
    } finally {
      copia.close();
    }
  } catch (error) {
    return {
      ok: false,
      details: [error instanceof Error ? error.message : String(error)],
    };
  }
}

/**
 * Devuelve el respaldo verificado al lugar de la base (F3).
 *
 * El llamador cierra primero la conexion abierta: con una sola conexion por
 * proceso (el sidecar es el unico escritor, §4.2), al cerrarla SQLite ya consolido
 * el WAL, asi que copiar el archivo alcanza para dejar la base exactamente como
 * estaba antes de migrar.
 */
export function restoreBackupFile(backupPath: string, dbPath: string): void {
  if (backupPath.trim() === "" || dbPath.trim() === "") {
    throw new Error("restoreBackupFile necesita la ruta del respaldo y la de la base");
  }

  copyFileSync(backupPath, dbPath);
}
