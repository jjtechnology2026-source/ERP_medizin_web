// Verificador offline del PIN del agente (S18 / casos D3 y H5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El backend guarda el PIN como argon2id, que Node no puede verificar sin una
// dependencia nativa nueva. Por eso al fijar el PIN el backend emite además un
// verificador PBKDF2-HMAC-SHA256, que viaja firmado en el lease y el POS puede
// recalcular con `node:crypto` sin dependencias nuevas.
//
// Formato exacto:
//   pbkdf2-sha256$<iteraciones>$<salt_base64_std>$<hash_base64_std>
// con 210000 iteraciones, 16 bytes de salt y 32 bytes de salida.
//
// REGLA DE ORO: un verificador ausente o malformado NUNCA autentica. El parser no
// lanza ni explica qué parte falló: devuelve `null` y la verificación falla cerrada.

import { pbkdf2Sync, timingSafeEqual } from "node:crypto";

export const PIN_VERIFIER_PREFIX = "pbkdf2-sha256";
export const PIN_VERIFIER_ITERATIONS = 210_000;
export const PIN_VERIFIER_SALT_BYTES = 16;
export const PIN_VERIFIER_HASH_BYTES = 32;

/** Tope defensivo: una cadena corrupta no puede colgar el sidecar con millones de iteraciones. */
const MAX_PIN_VERIFIER_ITERATIONS = 5_000_000;

export interface ParsedPinVerifier {
  iterations: number;
  salt: Buffer;
  hash: Buffer;
}

function decodeBase64Strict(value: string): Buffer | null {
  if (value === "" || value.length % 4 !== 0) {
    return null;
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return null;
  }

  const decoded = Buffer.from(value, "base64");

  // `Buffer.from` ignora caracteres inválidos y padding de más: re-codificar y
  // comparar es lo que garantiza que la cadena sea base64 estándar exacta.
  if (decoded.toString("base64") !== value) {
    return null;
  }

  return decoded;
}

/**
 * Interpreta el verificador. Devuelve `null` ante cualquier formato raro: nunca
 * lanza y nunca dice cuál de las partes falló.
 */
export function parsePinVerifier(raw: unknown): ParsedPinVerifier | null {
  if (typeof raw !== "string") {
    return null;
  }

  const partes = raw.trim().split("$");

  if (partes.length !== 4) {
    return null;
  }

  const [prefix, iteracionesRaw, saltRaw, hashRaw] = partes;

  if (prefix !== PIN_VERIFIER_PREFIX) {
    return null;
  }

  if (!/^[1-9][0-9]*$/.test(iteracionesRaw)) {
    return null;
  }

  const iterations = Number(iteracionesRaw);

  if (
    !Number.isSafeInteger(iterations) ||
    iterations < 1 ||
    iterations > MAX_PIN_VERIFIER_ITERATIONS
  ) {
    return null;
  }

  const salt = decodeBase64Strict(saltRaw);
  const hash = decodeBase64Strict(hashRaw);

  if (salt === null || hash === null) {
    return null;
  }

  if (salt.length !== PIN_VERIFIER_SALT_BYTES || hash.length !== PIN_VERIFIER_HASH_BYTES) {
    return null;
  }

  return { iterations, salt, hash };
}

/**
 * Verifica un PIN contra el verificador PBKDF2 con comparación de tiempo
 * constante. Cualquier duda (PIN no texto, verificador ausente o malformado)
 * devuelve `false`.
 */
export function verifyPinAgainstVerifier(pin: unknown, verifier: unknown): boolean {
  if (typeof pin !== "string") {
    return false;
  }

  const parsed = parsePinVerifier(verifier);

  if (parsed === null) {
    return false;
  }

  try {
    const derived = pbkdf2Sync(
      Buffer.from(pin, "utf8"),
      parsed.salt,
      parsed.iterations,
      parsed.hash.length,
      "sha256",
    );

    return derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}
