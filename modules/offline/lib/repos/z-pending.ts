// Cola local del reporte Z capturado sin internet (S15, C9 / §10 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// El Z se encola como una operacion `z.report` con clave de idempotencia estable
// por turno + fecha fiscal + numero de Z: un reintento tras un corte de luz o un
// crash devuelve la fila existente y no vuelve a registrar el cierre.
//
// El payload es exactamente el que arma `construirPayloadZ` (captura-maquina +
// registro). La validacion corre ANTES de tocar el outbox: un Z de maquina fiscal
// sin lectura no se encola.

import type { SqlDriver } from "../db/driver.ts";
import { enqueue, type OutboxItem } from "../outbox/engine.ts";
import { construirPayloadZ, validarZPending, type ZPendingInput } from "../z-report.ts";

export interface EnqueueZReportOptions {
  now?: string;
  /** Fila de la que depende (por ejemplo, la ultima venta del turno). */
  dependsOn?: number | null;
}

/** Clave estable del Z: mismo turno, misma fecha y mismo numero => misma fila. */
export function zIdempotencyKey(input: ZPendingInput): string {
  const sesion = typeof input.sesionCajaId === "string" ? input.sesionCajaId.trim() : "";
  const fecha = typeof input.fecha === "string" ? input.fecha.trim() : "";
  const numero = tokenNumero(input.numeroZ);

  return `z.report:${sesion}:${fecha}:${numero}`;
}

/**
 * Valida y encola el Z pendiente.
 *
 * Idempotente por `idempotency_key`: si el Z ya esta en la cola devuelve la misma
 * fila (mismo `seq`) sin duplicarla.
 */
export function enqueueZReport(
  driver: SqlDriver,
  input: ZPendingInput,
  opts: EnqueueZReportOptions = {},
): OutboxItem {
  const validacion = validarZPending(input);

  if (!validacion.ok) {
    throw new Error(
      `Z pendiente invalido: faltan ${validacion.missing.join(", ")}. Corregilo antes de encolarlo.`,
    );
  }

  const key = zIdempotencyKey(input);

  return enqueue(driver, {
    kind: "z.report",
    entityId: key,
    payload: construirPayloadZ(input),
    idempotencyKey: key,
    dependsOn: opts.dependsOn ?? null,
    now: opts.now,
  });
}

function tokenNumero(value: string | number | null): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }

  if (typeof value === "string") {
    return value.trim();
  }

  // En `libro` el numero de Z puede no existir: la clave igual queda estable.
  return "sin-numero";
}
