// Verificacion de la firma del permiso de turno (S3, S4, S6 / casos A1, A4, H1,
// H2 de `odd/tasks/pos-offline-desktop.md`).
//
// El backend emite el lease firmado con ed25519 al abrir la caja y publica su
// clave publica. El POS tiene que poder comprobar, sin red, que el permiso es
// autentico y no fue editado a mano: si no verifica, no hay venta offline.
//
// La canonicalizacion tiene que ser IDENTICA a la del backend:
//   - JSON compacto del lease SIN `signature`
//   - claves ordenadas lexicograficamente (orden de bytes UTF-8), en profundidad
//   - separadores `,` y `:` sin espacios
//   - el orden de los arreglos se conserva
// Si cambia una coma, la firma deja de verificar: por eso se prueba.

import { createPublicKey, verify } from "node:crypto";

/** Prefijo con el que el backend envia la firma: `ed25519:<base64>`. */
export const SIGNATURE_PREFIX = "ed25519:";

export interface SignedLease {
  [key: string]: unknown;
  signature?: string;
}

/**
 * Ordena las claves en profundidad. Los arreglos conservan su orden; solo se
 * reordenan las claves de los objetos.
 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);

  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};

    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeysDeep(source[key]);
    }

    return sorted;
  }

  return value;
}

/**
 * Payload canonico del lease: lo que se firma y lo que hay que reconstruir para
 * verificar. `signature` queda afuera por definicion.
 */
export function canonicalLeasePayload(lease: SignedLease): string {
  const { signature: _signature, ...rest } = lease;

  return JSON.stringify(sortKeysDeep(rest));
}

/**
 * Verifica la firma de un lease contra la clave publica del backend.
 *
 * Devuelve `false` ante cualquier duda (sin firma, prefijo raro, clave invalida,
 * base64 rota): un permiso que no se puede verificar no habilita ventas.
 */
export function verifyLeaseSignature(
  lease: SignedLease,
  publicKeyBase64: string,
): boolean {
  try {
    const signature = typeof lease.signature === "string" ? lease.signature : "";

    if (!signature.startsWith(SIGNATURE_PREFIX)) return false;

    const rawSignature = Buffer.from(
      signature.slice(SIGNATURE_PREFIX.length),
      "base64",
    );

    if (rawSignature.length !== 64) return false;

    const keyBytes = Buffer.from(publicKeyBase64, "base64");

    if (keyBytes.length !== 32) return false;

    // Una clave publica ed25519 "cruda" (32 bytes) se envuelve en DER para que
    // node:crypto la acepte sin depender de un formato PEM.
    const publicKey = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        keyBytes,
      ]),
      format: "der",
      type: "spki",
    });

    return verify(
      null,
      Buffer.from(canonicalLeasePayload(lease), "utf8"),
      publicKey,
      rawSignature,
    );
  } catch {
    return false;
  }
}
