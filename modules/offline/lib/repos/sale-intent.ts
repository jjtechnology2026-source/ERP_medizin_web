// Intencion de venta antes de imprimir/cobrar (S26 / casos B2 y D11 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El POS imprime el ticket y DESPUES persiste la venta. Un corte de luz entre las
// dos cosas deja papel entregado sin venta en el sistema. La intencion es una
// fila barata en SQLite — id de orden, agente y hora — que se escribe ANTES de
// imprimir y se borra cuando la venta se persiste (o cuando el cajero cancela).
//
// Si al arrancar queda una intencion viva, la terminal bloquea las ventas nuevas
// hasta reconciliar el comprobante. Solo hay dos salidas legales:
// - enlazarla a la venta guardada que YA lleva ese id (`linkSaleIntent`);
// - descartarla con un motivo explicito, que queda auditado (`discardSaleIntent`).
//
// Las lecturas y el arqueo no se bloquean: el turno se tiene que poder exportar.

import type { SqlDriver } from "../db/driver.ts";
import { logSync } from "./sync-log.ts";

export const SALE_INTENT_PENDING_CODE = "SALE_INTENT_PENDING";
export const SALE_INTENT_NOT_FOUND_CODE = "SALE_INTENT_NOT_FOUND";
export const SALE_INTENT_ORDER_NOT_FOUND_CODE = "SALE_INTENT_ORDER_NOT_FOUND";
export const SALE_INTENT_REASON_REQUIRED_CODE = "SALE_INTENT_REASON_REQUIRED";
export const SALE_INTENT_ID_REQUIRED_CODE = "SALE_INTENT_ID_REQUIRED";

export interface SaleIntent {
  orderId: string;
  agentId: string;
  createdAt: string;
}

export type SaleIntentResolution =
  | { ok: true; intent: SaleIntent }
  | { ok: false; code: string; message: string };

function normalizarId(orderId: string): string {
  return typeof orderId === "string" ? orderId.trim() : "";
}

/** La intencion sin resolver de la terminal, o `null` si no hay ninguna. */
export function loadSaleIntent(driver: SqlDriver): SaleIntent | null {
  const fila = driver.get<SaleIntent>(
    `SELECT order_id AS orderId, agent_id AS agentId, created_at AS createdAt
       FROM sale_intent
      ORDER BY created_at ASC, order_id ASC
      LIMIT 1`,
  );

  return fila === undefined ? null : { ...fila };
}

/** La intencion de una orden concreta, o `null`. */
export function findSaleIntent(driver: SqlDriver, orderId: string): SaleIntent | null {
  const id = normalizarId(orderId);

  if (id === "") {
    return null;
  }

  const fila = driver.get<SaleIntent>(
    `SELECT order_id AS orderId, agent_id AS agentId, created_at AS createdAt
       FROM sale_intent
      WHERE order_id = ?`,
    [id],
  );

  return fila === undefined ? null : { ...fila };
}

/**
 * Anota la intencion de venta. Idempotente por `orderId`: un reintento de la
 * misma orden no duplica la fila ni pisa la hora original (que es el dato que
 * despues dice cuando se imprimio el comprobante).
 */
export function recordSaleIntent(
  driver: SqlDriver,
  input: { orderId: string; agentId: string; at: string },
): SaleIntent {
  const orderId = normalizarId(input.orderId);
  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";

  if (orderId === "") {
    throw new Error("recordSaleIntent necesita el id de la orden");
  }

  if (agentId === "") {
    throw new Error("recordSaleIntent necesita el agente que cobra");
  }

  const existente = findSaleIntent(driver, orderId);

  if (existente !== null) {
    return existente;
  }

  driver.run("INSERT INTO sale_intent (order_id, agent_id, created_at) VALUES (?, ?, ?)", [
    orderId,
    agentId,
    input.at,
  ]);

  return { orderId, agentId, createdAt: input.at };
}

/** Borra la intencion de la orden. Devuelve `true` si habia una fila. */
export function clearSaleIntent(driver: SqlDriver, orderId: string): boolean {
  const existente = findSaleIntent(driver, orderId);

  if (existente === null) {
    return false;
  }

  driver.run("DELETE FROM sale_intent WHERE order_id = ?", [existente.orderId]);

  return true;
}

function mensajeSinIntencion(orderId: string): string {
  return `No hay un comprobante impreso pendiente de reconciliar con la orden ${orderId} en esta terminal.`;
}

/**
 * Salida legal 1: enlaza el comprobante impreso con la venta que YA se guardo
 * con ese mismo id (por ejemplo un corte entre persistir y limpiar la intencion).
 * Si esa venta no existe en la terminal, no se enlaza con la nada.
 */
export function linkSaleIntent(
  driver: SqlDriver,
  orderId: string,
  now: string,
): SaleIntentResolution {
  const id = normalizarId(orderId);
  const intent = findSaleIntent(driver, id);

  if (intent === null) {
    return { ok: false, code: SALE_INTENT_NOT_FOUND_CODE, message: mensajeSinIntencion(id) };
  }

  const orden = driver.get<{ id: string }>("SELECT id FROM order_local WHERE id = ?", [intent.orderId]);

  if (orden === undefined) {
    return {
      ok: false,
      code: SALE_INTENT_ORDER_NOT_FOUND_CODE,
      message: `No hay ninguna venta guardada en esta terminal con el id ${intent.orderId}: no se puede enlazar el comprobante a una venta que no existe. Registra la venta o descarta el comprobante con un motivo.`,
    };
  }

  driver.transaction(() => {
    driver.run("DELETE FROM sale_intent WHERE order_id = ?", [intent.orderId]);
    logSync(driver, {
      phase: "sale-intent",
      kind: "link",
      outcome: "ok",
      payloadExcerpt: `orderId=${intent.orderId};agent=${intent.agentId}`,
      at: now,
    });
  });

  return { ok: true, intent };
}

/**
 * Salida legal 2: descarta el comprobante con un motivo explicito. El motivo es
 * obligatorio y queda en la bitacora local: descartar no es borrar el rastro.
 */
export function discardSaleIntent(
  driver: SqlDriver,
  orderId: string,
  reason: string,
  now: string,
): SaleIntentResolution {
  const id = normalizarId(orderId);
  const intent = findSaleIntent(driver, id);

  if (intent === null) {
    return { ok: false, code: SALE_INTENT_NOT_FOUND_CODE, message: mensajeSinIntencion(id) };
  }

  const motivo = typeof reason === "string" ? reason.trim() : "";

  if (motivo === "") {
    return {
      ok: false,
      code: SALE_INTENT_REASON_REQUIRED_CODE,
      message:
        "Para descartar un comprobante pendiente hay que indicar el motivo: queda registrado en la auditoría de la terminal.",
    };
  }

  driver.transaction(() => {
    driver.run("DELETE FROM sale_intent WHERE order_id = ?", [intent.orderId]);
    logSync(driver, {
      phase: "sale-intent",
      kind: "discard",
      outcome: "ok",
      payloadExcerpt: `orderId=${intent.orderId};reason=${motivo}`,
      at: now,
    });
  });

  return { ok: true, intent };
}

/** Mensaje exacto del bloqueo de ventas mientras hay una intencion sin resolver. */
export function mensajeIntencionPendiente(orderId: string): string {
  return `Hay un comprobante impreso sin venta registrada (orden ${orderId}): no se puede cobrar otra venta hasta reconciliarlo. Enlázalo a la venta guardada o descártalo indicando el motivo.`;
}
