// Fallos explicitos de la base local (S26 / casos B7, B8, F3, F4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Nada de lo que le pasa a la base local puede terminar en el 500 generico de la
// ruta offline: el cajero necesita un CODIGO y un MENSAJE que le digan que hacer
// (restaurar el respaldo, liberar espacio, esperar) y el soporte necesita el
// codigo para diagnosticar. Este modulo es el unico lugar donde esos fallos se
// convierten en respuesta HTTP.

import { DISK_FULL_CODE, DISK_FULL_STATUS, diskFullBody, isDiskFullError } from "./disk.ts";
import { SchemaDowngradeError } from "./migrate.ts";

/** La base fallo `integrity_check`: la terminal queda en solo lectura (B7). */
export const LOCAL_DB_READ_ONLY_CODE = "LOCAL_DB_READ_ONLY";

/** El archivo de la base no se puede abrir (danado o no es SQLite). */
export const LOCAL_DB_UNREADABLE_CODE = "LOCAL_DB_UNREADABLE";

/** El respaldo previo a migrar no se pudo escribir o no paso la verificacion (F3). */
export const DB_BACKUP_FAILED_CODE = "DB_BACKUP_FAILED";

/** La migracion fallo; si habia respaldo verificado, se restauro (F3). */
export const DB_MIGRATION_FAILED_CODE = "DB_MIGRATION_FAILED";

/** La base es de una version mas nueva que esta aplicacion (F4). */
export const SCHEMA_DOWNGRADE_CODE = "SCHEMA_DOWNGRADE";

export const LOCAL_DB_READ_ONLY_MESSAGE =
  "La base local de la terminal está dañada (falló la verificación de integridad al arrancar): el POS quedó en modo solo lectura. Puedes consultar y exportar el turno, pero no se puede cobrar ni guardar nada nuevo. Restaura el respaldo o llama a soporte.";

export const LOCAL_DB_UNREADABLE_MESSAGE =
  "No se pudo abrir la base local de la terminal: el archivo está dañado o no es una base SQLite válida. Restaura el respaldo más reciente o llama a soporte: sin base local no se puede cobrar.";

export type OfflineStorageCode =
  | typeof LOCAL_DB_READ_ONLY_CODE
  | typeof LOCAL_DB_UNREADABLE_CODE
  | typeof DB_BACKUP_FAILED_CODE
  | typeof DB_MIGRATION_FAILED_CODE
  | typeof SCHEMA_DOWNGRADE_CODE
  | typeof DISK_FULL_CODE;

/** Fallo de la base local con el codigo y el estado HTTP que le corresponden. */
export class OfflineStorageError extends Error {
  code: OfflineStorageCode;
  status: number;

  constructor(code: OfflineStorageCode, message: string, status = 503) {
    super(message);
    this.name = "OfflineStorageError";
    this.code = code;
    this.status = status;
  }
}

/** Respuesta HTTP exacta para un fallo de la base local. */
export interface OfflineFailureAnswer {
  status: number;
  body: {
    success: false;
    offline: true;
    code: string;
    message: string;
  };
}

/**
 * Traduce un error de la base local a su respuesta explicita, o `null` si el
 * error es de otro tipo (el llamador decide entonces).
 *
 * `SchemaDowngradeError` (F4) tiene su propia respuesta: es una base mas nueva
 * que la aplicacion, no un fallo interno.
 */
export function describeStorageFailure(error: unknown): OfflineFailureAnswer | null {
  if (error instanceof OfflineStorageError) {
    return {
      status: error.status,
      body: { success: false, offline: true, code: error.code, message: error.message },
    };
  }

  if (error instanceof SchemaDowngradeError) {
    return {
      status: 503,
      body: { success: false, offline: true, code: SCHEMA_DOWNGRADE_CODE, message: error.message },
    };
  }

  if (isDiskFullError(error)) {
    return { status: DISK_FULL_STATUS, body: diskFullBody() };
  }

  return null;
}
