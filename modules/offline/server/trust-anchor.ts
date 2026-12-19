// Ancla de confianza de la clave publica del lease (S27 / caso H2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// La clave publica con la que se verifica la firma del lease NO puede vivir solo
// en la copia editable de SQLite: quien copie la base podria cambiar la clave y
// firmar un lease falso. El ancla vive fuera de la base cuando existe:
//
// 1. `MARA_POS_LEASE_PUBKEY` en el entorno del sidecar (la exporta el lanzador).
// 2. Un archivo junto a la base (`lease-pubkey.txt`, en la misma carpeta que
//    `OFFLINE_DB_PATH`), escrito por el instalador o el launcher.
// 3. SOLO si las dos anteriores faltan: la copia en `meta.lease_pubkey`. Ese
//    camino es el estado DEGRADADO y queda marcado en el snapshot de estado
//    local (`readTraySnapshot().leaseTrust`) para que soporte lo vea.
//
// Si hay un ancla externa pero la firma no verifica, se falla cerrado: nunca se
// cae a la copia editable de la base.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { SqlDriver } from "../lib/db/driver.ts";
import { getMeta } from "../lib/repos/meta.ts";
import { OFFLINE_DB_PATH_ENV } from "./store.ts";

/** Variable de entorno con la clave publica ed25519 (base64) del lease. */
export const LEASE_PUBKEY_ENV = "MARA_POS_LEASE_PUBKEY";

/** Archivo de clave publica que vive junto a la base local. */
export const LEASE_PUBKEY_FILE = "lease-pubkey.txt";

/** Clave de `meta` donde queda la copia editable (solo como respaldo). */
export const PUBKEY_META_KEY = "lease_pubkey";

export type LeaseTrustSource = "env" | "file" | "db" | "none";

export interface LeaseTrustAnchor {
  key: string;
  source: Exclude<LeaseTrustSource, "none">;
  /** `true` cuando el unico ancla es la copia editable de la base. */
  degraded: boolean;
}

export interface LeaseTrustInfo {
  source: LeaseTrustSource;
  degraded: boolean;
}

/**
 * Resuelve la clave publica del lease: entorno, archivo junto a la base, y como
 * ultimo recurso la base. `null` si no hay ninguna.
 */
export function resolveLeaseTrustAnchor(driver: SqlDriver): LeaseTrustAnchor | null {
  const delEntorno = (process.env[LEASE_PUBKEY_ENV] ?? "").trim();

  if (delEntorno !== "") {
    return { key: delEntorno, source: "env", degraded: false };
  }

  const delArchivo = leerArchivoDeClave();

  if (delArchivo !== null) {
    return { key: delArchivo, source: "file", degraded: false };
  }

  const deLaBase = (getMeta(driver, PUBKEY_META_KEY) ?? "").trim();

  if (deLaBase !== "") {
    return { key: deLaBase, source: "db", degraded: true };
  }

  return null;
}

/** Estado del ancla para el snapshot de estado local (H2, S27). */
export function describeLeaseTrust(driver: SqlDriver): LeaseTrustInfo {
  const ancla = resolveLeaseTrustAnchor(driver);

  if (ancla === null) {
    return { source: "none", degraded: true };
  }

  return { source: ancla.source, degraded: ancla.degraded };
}

/**
 * Lee `lease-pubkey.txt` de la carpeta de la base local. Un archivo vacio o
 * ilegible cuenta como ausente; si tiene contenido, es el ancla (aunque la clave
 * sea invalida: en ese caso la firma no verifica y se falla cerrado).
 */
function leerArchivoDeClave(): string | null {
  const dbPath = (process.env[OFFLINE_DB_PATH_ENV] ?? "").trim();

  if (dbPath === "") {
    return null;
  }

  const archivo = join(dirname(dbPath), LEASE_PUBKEY_FILE);

  try {
    if (!existsSync(archivo)) {
      return null;
    }

    const clave = readFileSync(archivo, "utf8").trim();

    return clave === "" ? null : clave;
  } catch {
    return null;
  }
}
