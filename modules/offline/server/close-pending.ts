// Cierre de caja cuyo envio al backend no confirma (caso C2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El cierre exige internet (S4): si el backend confirma, el comportamiento online
// no cambia. Si el envio NO confirma (red caida, timeout o backend caido), el POS
// no puede dejar el turno abierto para seguir vendiendo: pasa a CIERRE_PENDIENTE,
// encola la operacion `cierre` en la misma cola (idempotente por turno) detras de
// todo lo pendiente y el loop de sincronizacion la sigue reintentando.

import type { SqlDriver } from "../lib/db/driver.ts";
import { sealField } from "../lib/db/field-crypto.ts";
import { enqueue, getOutboxByKey, lastOutboxSeq, type OutboxItem } from "../lib/outbox/engine.ts";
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

  return (
    res.status === 408 ||
    res.status === 429 ||
    (res.status >= 500 && res.status <= 599)
  );
}

/** `true` cuando el backend rechaza el cierre porque el turno ya estaba cerrado. */
export function closeAlreadyClosed(res: ForwardResult): boolean {
  if (!res.ok || (res.status !== 400 && res.status !== 409)) return false;
  const body = res.body;
  let mensaje = "";
  if (typeof body === "string") mensaje = body;
  else if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    const raw = rec.message ?? rec.error ?? rec.detail;
    if (typeof raw === "string") mensaje = raw;
  }
  const normalizado = mensaje
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return /ya (esta|fue) cerrad|sesion ya cerrad/.test(normalizado);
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
    const clave = `cierre:${close.sesionCajaId}`;
    const item = enqueue(driver, {
      kind: "cierre",
      entityId: close.sesionCajaId,
      idempotencyKey: clave,
      payload: input.payload ?? {},
      dependsOn: lastOutboxSeq(driver),
      now: input.at,
    });

    // Un reintento explicito del cierre sobre una fila que quedo en conflicto
    // la rearma: si no, CIERRE_PENDIENTE queda trabado para siempre.
    if (item.state === "conflict") {
      driver.run(
        `UPDATE outbox
            SET state = 'pending', attempts = 0, next_attempt_at = NULL,
                last_error = NULL, payload_json = ?
          WHERE idempotency_key = ? AND state = 'conflict'`,
        [sealField(driver, JSON.stringify(input.payload ?? {})), clave],
      );

      return { close, item: getOutboxByKey(driver, clave) ?? item };
    }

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
