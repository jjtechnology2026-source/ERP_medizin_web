// Inbox de respuestas ya aplicadas (S2, S8 / caso A6 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Cuando el backend contesta una operacion del outbox, la respuesta se guarda
// antes de aplicarla. Si el POS se cae entre la respuesta y su aplicacion, o si el
// push se reintenta, `hasApplied` evita aplicar dos veces el mismo resultado.
//
// La PRIMERA respuesta es la que vale (`ON CONFLICT DO NOTHING`): el estado real
// de una operacion no cambia por reintentar el envio, y dejar que un reintento
// reescriba lo aplicado es justo lo que descuadra el turno.

import type { SqlDriver } from "../db/driver.ts";

export interface AppliedResponse {
  idempotencyKey: string;
  response: unknown;
  appliedAt: string;
}

export function hasApplied(driver: SqlDriver, idempotencyKey: string): boolean {
  const row = driver.get<{ idempotency_key: string }>(
    "SELECT idempotency_key FROM inbox_sync WHERE idempotency_key = ?",
    [idempotencyKey],
  );

  return row !== undefined;
}

/**
 * Guarda la respuesta aplicada. Idempotente: si la clave ya estaba, no cambia
 * nada (ni la respuesta ni la fecha).
 *
 * `response` puede ser JSON ya deserializado o un texto crudo; un string se guarda
 * tal cual para no envolverlo en comillas.
 */
export function recordApplied(
  driver: SqlDriver,
  idempotencyKey: string,
  response: unknown,
  appliedAt?: string,
): void {
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim() === "") {
    throw new Error("recordApplied necesita una idempotency_key no vacia");
  }

  const raw = typeof response === "string" ? response : JSON.stringify(response ?? null);

  driver.run(
    "INSERT INTO inbox_sync (idempotency_key, response_json, applied_at) VALUES (?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING",
    [idempotencyKey, raw, appliedAt ?? new Date().toISOString()],
  );
}

/** Respuesta guardada de una clave, o `null` si nunca se aplico. */
export function loadApplied(driver: SqlDriver, idempotencyKey: string): unknown | null {
  const row = driver.get<{ response_json: string }>(
    "SELECT response_json FROM inbox_sync WHERE idempotency_key = ?",
    [idempotencyKey],
  );

  if (row === undefined) {
    return null;
  }

  try {
    return JSON.parse(row.response_json);
  } catch {
    // Se guardo un texto crudo: se devuelve tal cual en lugar de fallar.
    return row.response_json;
  }
}
