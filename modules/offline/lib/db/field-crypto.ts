// H3: cifrado por campo en reposo para los datos sensibles del POS (AES-256-GCM).
//
// La clave vive fuera de pos.db: en produccion el shell la pasa por
// MARA_POS_DB_KEY; en pruebas/desarrollo se guarda en <pos.db>.key. Una base
// copiada a otra maquina sin su clave no se puede descifrar: los campos llevan
// el prefijo enc:v1 y el auth tag de GCM falla.

import type { SqlDriver } from "./driver.ts";

const PREFIX = "enc:v1:";

// node:fs/node:crypto se cargan por getBuiltinModule en tiempo de ejecucion: este
// modulo tambien llega al grafo del cliente por funciones puras de la bandeja,
// y un import estatico de node:fs rompe el build web (regla S9/G1).
function builtin<T>(name: string): T {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const loaded = proc?.getBuiltinModule?.(name);
  if (!loaded) {
    throw new Error("Modulo nativo no disponible: " + name);
  }
  return loaded as T;
}
function cryptoLib(): any {
  return builtin("node:crypto");
}
function fsLib(): any {
  return builtin("node:fs");
}

function parseKey(raw: string): Buffer {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, "hex");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 32) {
    return decoded;
  }
  throw new Error("MARA_POS_DB_KEY debe ser 32 bytes en hex (64 chars) o base64");
}

/** Resuelve la clave de la terminal; si falta, la genera junto a la base. */
export function resolveFieldKey(filePath: string): Buffer {
  const env = (process.env.MARA_POS_DB_KEY ?? "").trim();
  if (env !== "") {
    return parseKey(env);
  }
  if (filePath === ":memory:" || filePath === "") {
    return cryptoLib().randomBytes(32);
  }
  const fs = fsLib();
  const keyPath = filePath + ".key";
  if (fs.existsSync(keyPath)) {
    return parseKey(fs.readFileSync(keyPath, "utf8"));
  }
  const key = cryptoLib().randomBytes(32);
  fs.writeFileSync(keyPath, key.toString("hex"), { mode: 0o600 });
  return key;
}

function keyOf(driver: SqlDriver): Buffer {
  const key = driver.fieldKey;
  if (!key || key.length !== 32) {
    throw new Error("El driver local no tiene clave de cifrado de campos");
  }
  return key;
}

export function isEncrypted(value: string): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export function sealField(driver: SqlDriver, value: string): string {
  if (typeof value !== "string") {
    throw new Error("sealField necesita un string");
  }
  if (isEncrypted(value)) return value;
  const key = keyOf(driver);
  const c = cryptoLib();
  const iv = c.randomBytes(12);
  const cipher = c.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + iv.toString("base64url") + ":" + tag.toString("base64url") + ":" + ciphertext.toString("base64url");
}

export function openField(driver: SqlDriver, value: string): string {
  if (!isEncrypted(value)) return value;
  const parts = value.slice(PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error("Campo cifrado con formato invalido");
  }
  const key = keyOf(driver);
  try {
    const c = cryptoLib();
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    const decipher = c.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("No se pudo descifrar el dato local: falta la clave de esta terminal o la base pertenece a otra maquina");
  }
}

export function sealNullable(driver: SqlDriver, value: string | null): string | null {
  return value === null ? null : sealField(driver, value);
}

export function openNullable(driver: SqlDriver, value: string | null): string | null {
  return value === null ? null : openField(driver, value);
}

/**
 * Cifra los datos legados que quedaron en claro en una base anterior a H3.
 * Idempotente: ignora lo que ya tiene prefijo enc:v1 y no toca schema_version.
 */
export function encryptLegacyFields(driver: SqlDriver): void {
  driver.transaction(() => {
    const metas = driver.all<{ key: string; value: string }>(
      "SELECT key, value FROM meta WHERE key <> 'schema_version'",
    );
    for (const fila of metas) {
      if (fila.value !== null && !isEncrypted(fila.value)) {
        driver.run("UPDATE meta SET value = ? WHERE key = ?", [sealField(driver, fila.value), fila.key]);
      }
    }

    const agentes = driver.all<{ id: string; permitsJson: string; pinHash: string | null }>(
      "SELECT id, permits_json AS permitsJson, pin_hash AS pinHash FROM agent_cache",
    );
    for (const fila of agentes) {
      if (fila.permitsJson !== null && !isEncrypted(fila.permitsJson)) {
        driver.run("UPDATE agent_cache SET permits_json = ? WHERE id = ?", [sealField(driver, fila.permitsJson), fila.id]);
      }
      if (fila.pinHash !== null && !isEncrypted(fila.pinHash)) {
        driver.run("UPDATE agent_cache SET pin_hash = ? WHERE id = ?", [sealField(driver, fila.pinHash), fila.id]);
      }
    }

    const ordenes = driver.all<{ id: string; payloadJson: string }>(
      "SELECT id, payload_json AS payloadJson FROM order_local",
    );
    for (const fila of ordenes) {
      if (fila.payloadJson !== null && !isEncrypted(fila.payloadJson)) {
        driver.run("UPDATE order_local SET payload_json = ? WHERE id = ?", [sealField(driver, fila.payloadJson), fila.id]);
      }
    }

    const cola = driver.all<{ seq: number; payloadJson: string }>(
      "SELECT seq, payload_json AS payloadJson FROM outbox",
    );
    for (const fila of cola) {
      if (fila.payloadJson !== null && !isEncrypted(fila.payloadJson)) {
        driver.run("UPDATE outbox SET payload_json = ? WHERE seq = ?", [sealField(driver, fila.payloadJson), fila.seq]);
      }
    }

    const leases = driver.all<{ id: string; signature: string }>(
      "SELECT sesion_caja_id AS id, signature FROM session_lease",
    );
    for (const fila of leases) {
      if (fila.signature !== null && !isEncrypted(fila.signature)) {
        driver.run("UPDATE session_lease SET signature = ? WHERE sesion_caja_id = ?", [sealField(driver, fila.signature), fila.id]);
      }
    }
  });
}
