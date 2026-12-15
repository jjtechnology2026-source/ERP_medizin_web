// Cierre de caja cuyo envio al backend no confirma (caso C2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El cierre exige internet (S4): si el backend confirma, el comportamiento online
// no cambia. Si el envio NO confirma (red caida, timeout o backend caido), el POS
// no puede dejar el turno abierto para seguir vendiendo: pasa a CIERRE_PENDIENTE,
// encola la operacion `cierre` en la misma cola (idempotente por turno) detras de
// todo lo pendiente y el loop de sincronizacion la sigue reintentando.

import type { SqlDriver } from "../lib/db/driver.ts";
import { enqueue, lastOutboxSeq, type OutboxItem } from "../lib/outbox/engine.ts";
import { loadLease } from "../lib/repos/lease.ts";
import { markClosePending, type PendingClose } from "../lib/repos/cierre-pendiente.ts";
import type { ForwardResult } from "./forward.ts";

/**
 * `true` cuando el envio del cierre no confirma la operacion.
 *
 * Un 4xx es una respuesta REAL del backend (sesion ya cerrada, permisos): se
 * propaga tal cual y el comportamiento online no cambia. Solo la caida de red, el
 * timeout y un 5xx dejan el cierre pendiente.
 */
export function closeSendUnconfirmed(res: ForwardResult): boolean {
  if (!res.ok) {
    return true;
  }

  return res.status >= 500 && res.status <= 599;
}

/** Turno del cierre: lo que venga en el body o el lease abierto en esta terminal. */
export function closeSessionIdFrom(body: unknown, driver: SqlDriver): string | null {
  const delBody = sesionDeBody(body);

  if (delBody !== null) {
    return delBody;
  }

  const lease = loadLease(driver);
  const delLease = typeof lease?.sesionCajaId === "string" ? lease.sesionCajaId.trim() : "";

  return delLease === "" ? null : delLease;
}

export interface RegisterPendingCloseInput {
  sesionCajaId: string;
  payload: unknown;
  at: string;
  lastError?: string | null;
}

export interface RegisterPendingCloseResult {
  close: PendingClose;
  item: OutboxItem;
}

/**
 * Deja el turno en CIERRE_PENDIENTE y encola el cierre en UNA transaccion.
 *
 * La clave `cierre:<sesion>` es estable: reintentar el cierre no duplica la fila
 * ni la operacion en el backend. `depends_on` apunta a la ultima fila de la cola
 * para que el cierre viaje despues de las ventas, el arqueo y el Z.
 */
export function registerPendingClose(
  driver: SqlDriver,
  input: RegisterPendingCloseInput,
): RegisterPendingCloseResult {
  const lastError =
    typeof input.lastError === "string" && input.lastError.trim() !== ""
      ? input.lastError.trim()
      : null;

  return driver.transaction(() => {
    const close = markClosePending(driver, {
      sesionCajaId: input.sesionCajaId,
      at: input.at,
      lastError,
    });
    const item = enqueue(driver, {
      kind: "cierre",
      entityId: close.sesionCajaId,
      idempotencyKey: `cierre:${close.sesionCajaId}`,
      payload: input.payload ?? {},
      dependsOn: lastOutboxSeq(driver),
      now: input.at,
    });

    return { close, item };
  });
}

function sesionDeBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }

  const registro = body as Record<string, unknown>;
  const crudo =
    registro.sesion_caja_id ?? registro.sesionCajaId ?? registro.sessionId ?? registro.id;
  const texto = typeof crudo === "string" ? crudo.trim() : "";

  return texto === "" ? null : texto;
}
