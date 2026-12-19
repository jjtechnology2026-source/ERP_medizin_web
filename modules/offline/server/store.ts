// Base local del POS offline: una sola apertura por proceso (S7, S8, S26 /
// casos B1, B3, B7, B8, B9, F3, F4 de `odd/tasks/pos-offline-desktop.md`).
//
// El sidecar de escritorio abre el SQLite y lo deja abierto todo el turno: es el
// UNICO escritor (§4.2). Por eso la apertura se memoiza en una promesa de modulo y
// no se crea una conexion por request.
//
// Este archivo no lo importa nunca la web: la ruta offline responde 404 antes
// (G1) y el import es dinamico detras de la capacidad (G4). `node:sqlite` entra
// dentro del driver por `import()` dinamico, asi que tampoco aparece en el bundle.
//
// El arranque tiene un orden FIJO, y cada paso es una garantia distinta:
// 1. `PRAGMA integrity_check` (B7). Si la base esta danada, la terminal entra en
//    modo solo lectura: se puede consultar y exportar el turno, no cobrar. Las
//    lecturas siguen funcionando; las escrituras se rechazan con codigo y mensaje.
// 2. Respaldo + VERIFICACION antes de migrar (F3). `VACUUM INTO` escribe el
//    respaldo, se reabre y se le corre `integrity_check`. Si el respaldo falla (o
//    no verifica), la migracion NO se ejecuta y el error es explicito: no se
//    "sigue igual y que quede en el log".
// 3. Migracion. Si la base es mas nueva que esta aplicacion, `SchemaDowngradeError`
//    se convierte en su propia respuesta (F4) sin tocar nada. Si la migracion
//    falla despues de un respaldo verificado, se RESTAURA el respaldo y se
//    informa con codigo (F3).
// 4. Espacio en disco antes de cobrar (B8): se mira el espacio libre de la
//    carpeta de la base; por debajo del umbral documentado, DISK_FULL.

import { rmSync } from "node:fs";
import { dirname } from "node:path";

import type { SqlDriver } from "../lib/db/driver.ts";
import { openSqliteDriver } from "../lib/db/driver.ts";
import {
  latestSchemaVersion,
  migrate,
  readSchemaVersion,
  SchemaDowngradeError,
} from "../lib/db/migrate.ts";
import {
  backupBeforeMigrate,
  checkIntegrity,
  restoreBackupFile,
  verifyBackupFile,
} from "../lib/db/integrity.ts";
import {
  DISK_FULL_CODE,
  DISK_FULL_MESSAGE,
  DISK_FULL_STATUS,
  checkDiskSpace,
  diskFreeThresholdBytes,
  isDiskFullError,
} from "../lib/db/disk.ts";
import { encryptLegacyFields } from "../lib/db/field-crypto.ts";
import {
  DB_BACKUP_FAILED_CODE,
  DB_MIGRATION_FAILED_CODE,
  LOCAL_DB_READ_ONLY_CODE,
  LOCAL_DB_READ_ONLY_MESSAGE,
  LOCAL_DB_UNREADABLE_CODE,
  LOCAL_DB_UNREADABLE_MESSAGE,
  OfflineStorageError,
  SCHEMA_DOWNGRADE_CODE,
} from "../lib/db/failures.ts";

/** Variable de entorno con la ruta del archivo SQLite de la terminal. */
export const OFFLINE_DB_PATH_ENV = "OFFLINE_DB_PATH";

/** Motivo visible del modo solo lectura (B7). */
export interface OfflineReadOnlyStatus {
  code: typeof LOCAL_DB_READ_ONLY_CODE;
  message: string;
  /** Detalle del `PRAGMA integrity_check`, para el soporte. */
  details: string[];
}

/** Rechazo de una escritura local: el cuerpo HTTP que la ruta devuelve tal cual. */
export interface WriteRefusal {
  status: number;
  code: string;
  message: string;
}

interface StoreState {
  /** Apertura en curso o ya hecha. `null` = todavia no se intento. */
  driverPromise: Promise<SqlDriver> | null;
  driver: SqlDriver | null;
  /** Ruta de la base abierta: el chequeo de espacio mira su carpeta (B8). */
  path: string | null;
  readOnly: OfflineReadOnlyStatus | null;
  /**
   * Fallo de arranque ya diagnosticado (base ilegible, respaldo fallido,
   * migracion fallida, base mas nueva). Se repite tal cual en cada intento: no se
   * vuelve a abrir ni a restaurar la base en cada request.
   */
  failure: OfflineStorageError | null;
}

const state: StoreState = {
  driverPromise: null,
  driver: null,
  path: null,
  readOnly: null,
  failure: null,
};

/**
 * Base local del POS, abierta una sola vez por proceso.
 *
 * Si la apertura falla por configuracion, la promesa se descarta y el proximo
 * intento vuelve a probar: una ruta mal configurada no puede dejar la terminal
 * sin base hasta que alguien reinicie el proceso.
 */
export function getOfflineDriver(): Promise<SqlDriver> {
  if (state.driverPromise === null) {
    state.driverPromise = openOfflineDriver().catch((error: unknown) => {
      state.driverPromise = null;
      throw error;
    });
  }

  return state.driverPromise;
}

async function openOfflineDriver(): Promise<SqlDriver> {
  if (state.failure !== null) {
    throw state.failure;
  }

  const path = (process.env[OFFLINE_DB_PATH_ENV] ?? "").trim();

  if (path === "") {
    throw new Error(
      `Falta ${OFFLINE_DB_PATH_ENV}: el modo offline necesita la ruta del archivo SQLite de la terminal ` +
        "(por ejemplo %APPDATA%/POS/pos.db). Sin base local no se puede vender sin internet.",
    );
  }

  let driver: SqlDriver;

  try {
    driver = await openSqliteDriver(path);
  } catch (error) {
    // B8: si el disco esta lleno incluso para crear la base, el cajero recibe el
    // aviso de liberar espacio, no "archivo dañado".
    if (isDiskFullError(error)) {
      throw fallarArranque(
        null,
        new OfflineStorageError(
          DISK_FULL_CODE,
          `${DISK_FULL_MESSAGE} (${motivoDe(error)})`,
          DISK_FULL_STATUS,
        ),
      );
    }

    // B7: un archivo que ni siquiera abre como SQLite tiene su respuesta
    // explicita; nunca un 500 mudo.
    throw fallarArranque(
      null,
      new OfflineStorageError(
        LOCAL_DB_UNREADABLE_CODE,
        `${LOCAL_DB_UNREADABLE_MESSAGE} (${motivoDe(error)})`,
      ),
    );
  }

  state.driver = driver;
  state.path = path;

  // B7: la integridad se verifica ANTES de tocar nada. Una base danada no se
  // migra: se marca el modo solo lectura y se devuelve el driver para que las
  // lecturas y la exportacion del turno sigan funcionando.
  const integridad = checkIntegrity(driver);

  if (!integridad.ok) {
    state.readOnly = {
      code: LOCAL_DB_READ_ONLY_CODE,
      message: LOCAL_DB_READ_ONLY_MESSAGE,
      details: integridad.details,
    };

    return driver;
  }

  const versionPrevia = readSchemaVersion(driver);
  const nueva = latestSchemaVersion();
  let respaldo: string | null = null;

  // F3: solo cuando hay algo que migrar (la version guardada es menor que la mas
  // nueva) y nunca sobrescribiendo un respaldo previo: el archivo lleva la
  // version de origen, asi que un choque es un respaldo que ya existe y no se
  // pisa.
  if (versionPrevia > 0 && versionPrevia < nueva) {
    const destino = `${path}.v${versionPrevia}.bak`;

    try {
      backupBeforeMigrate(driver, versionPrevia, destino);
    } catch (error) {
      throw fallarArranque(
        driver,
        new OfflineStorageError(
          DB_BACKUP_FAILED_CODE,
          `No se pudo escribir el respaldo de la base local (version ${versionPrevia}) antes de migrar, así que la migración no se ejecutó y la base quedó intacta: ${motivoDe(error)}. Libera espacio o revisa los permisos de la carpeta de la terminal.`,
        ),
      );
    }

    const verificacion = await verifyBackupFile(destino);

    if (!verificacion.ok) {
      throw fallarArranque(
        driver,
        new OfflineStorageError(
          DB_BACKUP_FAILED_CODE,
          `El respaldo de la base local (version ${versionPrevia}) en ${destino} no pasó la verificación de integridad, así que la migración no se ejecutó: ${verificacion.details.join("; ")}. Libera espacio o llama a soporte.`,
        ),
      );
    }

    respaldo = destino;
  }

  try {
    migrate(driver);
    encryptLegacyFields(driver);
  } catch (error) {
    if (error instanceof SchemaDowngradeError) {
      // F4: una base mas nueva que esta aplicacion no se toca; se responde con su
      // propia respuesta explicita.
      throw fallarArranque(
        driver,
        new OfflineStorageError(SCHEMA_DOWNGRADE_CODE, error.message),
      );
    }

    const restaurado = restaurarRespaldo(driver, respaldo, path);

    throw fallarArranque(
      null,
      new OfflineStorageError(
        DB_MIGRATION_FAILED_CODE,
        `La migración de la base local falló: ${motivoDe(error)}. ${
          restaurado
            ? `Se restauró el respaldo verificado (${respaldo}), así que la base quedó como estaba antes de migrar.`
            : "No había respaldo previo que restaurar: la base quedó en su versión anterior."
        } Actualiza o reinstala la aplicación y llama a soporte.`,
      ),
    );
  }

  return driver;
}

/**
 * Cierra el driver, guarda el fallo y lo devuelve para poder lanzarlo con
 * `throw`. `driver` puede ser `null` si ya se cerro al restaurar el respaldo.
 */
function fallarArranque(driver: SqlDriver | null, failure: OfflineStorageError): OfflineStorageError {
  if (driver !== null) {
    cerrarDriver(driver);
  }

  state.driver = null;
  state.failure = failure;

  return failure;
}

function cerrarDriver(driver: SqlDriver): void {
  try {
    driver.close();
  } catch {
    // Ya estaba cerrado: el error que importa es el original.
  }
}

/**
 * F3: restaura el respaldo verificado sobre la base que quedo a medio migrar.
 * Cierra la conexion antes de copiar: con un solo escritor, al cerrar SQLite ya
 * consolido el WAL y la copia del respaldo deja la base exactamente como estaba.
 */
function restaurarRespaldo(
  driver: SqlDriver,
  respaldo: string | null,
  path: string,
): boolean {
  cerrarDriver(driver);
  state.driver = null;

  if (respaldo === null) {
    return false;
  }

  restoreBackupFile(respaldo, path);

  // El respaldo ya se copio sobre la base: dejarlo en disco haria que el proximo
  // arranque choque con `VACUUM INTO` (no sobrescribe) y falle para siempre con
  // DB_BACKUP_FAILED.
  try {
    rmSync(respaldo, { force: true });
  } catch {
    // Si no se puede borrar, el respaldo restaurado sigue siendo valido.
  }

  return true;
}

function motivoDe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Motivo del modo solo lectura, o `null` si la base esta sana (B7). */
export function offlineReadOnly(): OfflineReadOnlyStatus | null {
  return state.readOnly;
}

/**
 * Unico permiso de escritura local (B7, B8).
 *
 * Devuelve el rechazo explicito o `null` si la terminal puede escribir:
 * - base en modo solo lectura por `integrity_check` fallido (B7);
 * - carpeta de la base sin espacio libre suficiente (B8).
 *
 * Las lecturas NO pasan por aca: el turno se tiene que poder consultar y exportar
 * aunque no se pueda cobrar.
 */
export function checkWriteAllowed(): WriteRefusal | null {
  if (state.readOnly !== null) {
    return { status: 423, code: state.readOnly.code, message: state.readOnly.message };
  }

  if (state.path !== null) {
    const espacio = checkDiskSpace(dirname(state.path), {
      thresholdBytes: diskFreeThresholdBytes(),
    });

    if (!espacio.ok) {
      return { status: DISK_FULL_STATUS, code: DISK_FULL_CODE, message: DISK_FULL_MESSAGE };
    }
  }

  return null;
}

/** Solo para pruebas: olvida la apertura memoizada y el estado del proceso. */
export function resetOfflineStoreForTests(): void {
  if (state.driver !== null) {
    cerrarDriver(state.driver);
  }

  state.driverPromise = null;
  state.driver = null;
  state.path = null;
  state.readOnly = null;
  state.failure = null;
}
