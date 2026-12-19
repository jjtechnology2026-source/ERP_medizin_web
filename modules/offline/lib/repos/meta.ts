// Metadatos de la base local del POS offline (S7, S8 / casos B9, F3 de
// `odd/tasks/pos-offline-desktop.md`).
//
// `meta` es la tabla clave/valor del sidecar: `schema_version`, TTL del cache,
// flags de capacidad y la marca de la ultima sincronizacion completa. Todo se
// guarda como TEXT (es el tipo de la columna); la conversion a numero es
// explicita en `getNumberMeta` para no confundir "ausente" con "0".

import type { SqlDriver } from "../db/driver.ts";
import { openField, sealField } from "../db/field-crypto.ts";

/** Clave de `meta` con la tasa congelada al abrir turno (D1, D2). */
export const RATE_META_KEY = "rate";

/** Valor guardado, o `null` si la clave no existe. */
export function getMeta(driver: SqlDriver, key: string): string | null {
  const row = driver.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key]);
  if (row === undefined) return null;
  return key === "schema_version" ? row.value : openField(driver, row.value);
}

/** Crea o reemplaza la clave. Upsert en una sola sentencia: no hay carrera. */
export function setMeta(driver: SqlDriver, key: string, value: string): void {
  if (typeof key !== "string" || key.trim() === "") {
    throw new Error("setMeta necesita una clave no vacia");
  }

  const stored = key === "schema_version" ? value : sealField(driver, value);
  driver.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, stored],
  );
}

/**
 * Lee un metadato numerico.
 *
 * - Clave ausente: `null` (no 0). "Nunca sincronice" no es lo mismo que "cero
 *   sincronizaciones".
 * - Valor que no es un numero finito: lanza. Un flag corrupto convertido en 0 en
 *   silencio es justo el tipo de dato que descuadra el turno mas adelante.
 */
export function getNumberMeta(driver: SqlDriver, key: string): number | null {
  const raw = getMeta(driver, key);

  if (raw === null) {
    return null;
  }

  const value = Number(raw);

  if (raw.trim() === "" || !Number.isFinite(value)) {
    throw new Error(
      `meta.${key} no es un numero valido: ${JSON.stringify(raw)}. La base necesita revision antes de seguir.`,
    );
  }

  return value;
}
