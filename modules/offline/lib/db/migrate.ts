// Migraciones de la base local del POS offline (casos F3 y F4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Reglas:
// - Cada migracion corre en su propia transaccion: si el SQL falla, la base queda
//   en la version anterior completa, no a medio migrar.
// - `meta.schema_version` guarda la version aplicada. Es la unica fuente de
//   verdad: no se deduce del esquema.
// - Volver a ejecutar `migrate()` sobre una base al dia no hace nada y devuelve
//   `applied: []` (idempotente).
// - Si la base esta en una version MAS NUEVA que la ultima que conoce este build,
//   se lanza `SchemaDowngradeError` y NO se toca nada: un rollback a una version
//   anterior de la app no puede migrar hacia atras una base mas nueva (caso F4).

import type { SqlDriver } from "./driver.ts";
import { MIGRATIONS, type Migration } from "./schema.ts";

/** Clave de `meta` donde vive la version aplicada. */
export const SCHEMA_VERSION_KEY = "schema_version";

export interface MigrationResult {
  /** Version con la que arranco la base. */
  from: number;
  /** Version al terminar. Igual a `from` si no habia nada pendiente. */
  to: number;
  /** Migraciones aplicadas, como `<version>_<nombre>`. Vacio si ya estaba al dia. */
  applied: string[];
}

/**
 * La base local es mas nueva que esta aplicacion. Se lanza ANTES de escribir
 * nada: la base queda intacta y el arranque se bloquea.
 */
export class SchemaDowngradeError extends Error {
  dbVersion: number;
  appVersion: number;

  constructor(dbVersion: number, appVersion: number) {
    super(
      `La base local esta en la version de esquema ${dbVersion} y esta aplicacion solo conoce hasta la ${appVersion}. ` +
        "Volver a una version anterior no puede tocar una base mas nueva: instala de nuevo la version que migro la base o restaura el respaldo previo.",
    );
    this.name = "SchemaDowngradeError";
    this.dbVersion = dbVersion;
    this.appVersion = appVersion;
  }
}

/**
 * Aplica las migraciones pendientes, cada una en su propia transaccion.
 *
 * `migrations` se puede inyectar en pruebas o en el arranque del sidecar; por
 * defecto usa las del build (`MIGRATIONS`).
 */
export function migrate(
  driver: SqlDriver,
  migrations: ReadonlyArray<Migration> = MIGRATIONS,
): MigrationResult {
  const ordered = [...migrations].sort((left, right) => left.version - right.version);
  const from = readSchemaVersion(driver);
  const newest = ordered.length > 0 ? ordered[ordered.length - 1].version : 0;

  if (from > newest) {
    throw new SchemaDowngradeError(from, newest);
  }

  const applied: string[] = [];

  for (const migration of ordered) {
    if (migration.version <= from) {
      continue;
    }

    driver.transaction(() => {
      driver.exec(migration.sql);
      driver.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [SCHEMA_VERSION_KEY, String(migration.version)],
      );
    });

    applied.push(`${migration.version}_${migration.name}`);
  }

  return {
    from,
    to: applied.length > 0 ? readSchemaVersion(driver) : from,
    applied,
  };
}

/**
 * Ultima version que conoce este build. La usa el arranque para decidir si hay
 * algo que migrar (y por lo tanto si hay que respaldar antes, F3).
 */
export function latestSchemaVersion(migrations: ReadonlyArray<Migration> = MIGRATIONS): number {
  return migrations.reduce((maxima, migracion) => Math.max(maxima, migracion.version), 0);
}

/** Version del esquema en la base. 0 cuando la base es nueva (sin `meta`). */
export function readSchemaVersion(driver: SqlDriver): number {
  const hasMeta = driver.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  );

  if (hasMeta === undefined) {
    return 0;
  }

  const row = driver.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [
    SCHEMA_VERSION_KEY,
  ]);

  if (row === undefined) {
    return 0;
  }

  const version = Number(row.value);

  if (!Number.isInteger(version) || version < 0) {
    throw new Error(
      `meta.${SCHEMA_VERSION_KEY} invalido: ${JSON.stringify(row.value)}. La base necesita restauracion desde respaldo.`,
    );
  }

  return version;
}
