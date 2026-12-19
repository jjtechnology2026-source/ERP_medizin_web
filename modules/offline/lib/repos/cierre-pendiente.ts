// Estado CIERRE_PENDIENTE del turno local (caso C2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Cuando el cajero inicia el cierre y su envio al backend NO confirma (red caida,
// timeout o backend caido), el turno no se puede reabrir ni seguir vendiendo: la
// sesion ya se empezo a cerrar. El estado vive en `meta` (una sola fila logica
// por terminal, igual que la tasa congelada) y sobrevive a cerrar y abrir la app.
//
// REGLAS:
// - Mientras exista, `order.created` se rechaza con codigo y mensaje explicitos.
// - El cierre encolado (`outbox.kind = 'cierre'`) se sigue reintentando; cuando el
//   backend lo confirma, `clearPendingClose` saca al turno del estado.
// - Un valor corrupto en `meta` LANZA: no se puede adivinar si el turno esta
//   cerrado o abierto con plata adentro.

import type { SqlDriver } from "../db/driver.ts";
import {
  CIERRE_PENDIENTE_CODE,
  CIERRE_PENDIENTE_MESSAGE,
} from "../close-guard.ts";
import { getMeta, setMeta } from "./meta.ts";

// El codigo y el mensaje viven en el modulo puro de cierre para que la UI de
// cierre los muestre sin importar codigo del sidecar. Se reexportan aca para
// conservar el punto de importacion del sidecar.
export { CIERRE_PENDIENTE_CODE, CIERRE_PENDIENTE_MESSAGE };

/** Clave de `meta` donde vive el estado. */
export const CIERRE_PENDIENTE_META_KEY = "cierre_pendiente";

export interface PendingClose {
  sesionCajaId: string;
  /** ISO-8601 de cuando se inicio el cierre que no confirmo. */
  startedAt: string;
  /** Ultimo motivo del envio no confirmado, para diagnostico del cajero. */
  lastError: string | null;
}

export interface MarkClosePendingInput {
  sesionCajaId: string;
  at: string;
  lastError?: string | null;
}

/** Marca el turno como pendiente de cierre y guarda el motivo del envio fallido. */
export function markClosePending(driver: SqlDriver, input: MarkClosePendingInput): PendingClose {
  const sesionCajaId = typeof input.sesionCajaId === "string" ? input.sesionCajaId.trim() : "";

  if (sesionCajaId === "") {
    throw new Error("markClosePending necesita la sesion de caja");
  }

  const startedAt = canonical(input.at);
  const lastError =
    typeof input.lastError === "string" && input.lastError.trim() !== ""
      ? input.lastError.trim()
      : null;
  const pendiente: PendingClose = { sesionCajaId, startedAt, lastError };

  setMeta(driver, CIERRE_PENDIENTE_META_KEY, JSON.stringify(pendiente));

  return pendiente;
}

/**
 * Estado pendiente de cierre, o `null` si el turno no esta en CIERRE_PENDIENTE.
 * Un valor corrupto lanza con el detalle: la base necesita revision.
 */
export function loadPendingClose(driver: SqlDriver): PendingClose | null {
  const raw = getMeta(driver, CIERRE_PENDIENTE_META_KEY);

  if (raw === null || raw.trim() === "") {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `meta.${CIERRE_PENDIENTE_META_KEY} corrupto: ${JSON.stringify(raw)}. La base necesita restauracion desde respaldo.`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`meta.${CIERRE_PENDIENTE_META_KEY} corrupto: ${JSON.stringify(raw)}`);
  }

  const registro = parsed as Record<string, unknown>;
  const sesionCajaId =
    typeof registro.sesionCajaId === "string" ? registro.sesionCajaId.trim() : "";
  const startedAt = typeof registro.startedAt === "string" ? registro.startedAt : "";

  if (sesionCajaId === "" || Number.isNaN(Date.parse(startedAt))) {
    throw new Error(`meta.${CIERRE_PENDIENTE_META_KEY} corrupto: ${JSON.stringify(raw)}`);
  }

  const lastError =
    typeof registro.lastError === "string" && registro.lastError.trim() !== ""
      ? registro.lastError
      : null;

  return { sesionCajaId, startedAt: canonical(startedAt), lastError };
}

/** El backend confirmo el cierre: el turno deja de estar pendiente. */
export function clearPendingClose(driver: SqlDriver): void {
  driver.run("DELETE FROM meta WHERE key = ?", [CIERRE_PENDIENTE_META_KEY]);
}

/** `true` si el turno esta pendiente de cierre (C2). */
export function isClosePending(driver: SqlDriver): boolean {
  return loadPendingClose(driver) !== null;
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida del cierre pendiente: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
