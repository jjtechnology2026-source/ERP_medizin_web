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
import { openField, sealField } from "../db/field-crypto.ts";
import { enqueue, getOutboxByKey, type OutboxItem } from "../outbox/engine.ts";
import {
  construirPayloadZ,
  validarZPending,
  zOrigenFor,
  type ZPendingInput,
} from "../z-report.ts";

export interface EnqueueZReportOptions {
  now?: string;
  /** Fila de la que depende (por ejemplo, la ultima venta del turno). */
  dependsOn?: number | null;
}

/**
 * Clave estable del Z: mismo turno, fecha, origen y numero => misma fila. Incluye
 * el origen para que dos cierres de la misma fecha con el mismo numero pero de
 * modos de facturacion distintos no se pisen.
 */
export function zIdempotencyKey(input: ZPendingInput): string {
  const sesion = typeof input.sesionCajaId === "string" ? input.sesionCajaId.trim() : "";
  const fecha = typeof input.fecha === "string" ? input.fecha.trim() : "";
  const numero = tokenNumero(input.numeroZ);

  return `z.report:${sesion}:${fecha}:${zOrigenFor(input.modo)}:${numero}`;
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

/**
 * Igual que `enqueueZReport`, pero si la fila ya existe y todavia no es terminal
 * actualiza su payload: la captura de la maquina llega primero y el registro del
 * mismo Z llega despues; los dos son UNA sola operacion en la cola, no dos.
 *
 * Si la fila ya esta `done` o en `conflict`, no se toca: una operacion cerrada o
 * en manos de un supervisor no se reescribe sola.
 */
export function upsertZReport(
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
  const payloadNuevo = construirPayloadZ(input);

  return driver.transaction(() => {
    const existente = getOutboxByKey(driver, key);

    if (existente === null) {
      return enqueue(driver, {
        kind: "z.report",
        entityId: key,
        payload: payloadNuevo,
        idempotencyKey: key,
        dependsOn: opts.dependsOn ?? null,
        now: opts.now,
      });
    }

    if (existente.state === "done" || existente.state === "conflict") {
      return existente;
    }

    const payloadExistente = registro(existente.payload);
    const capturaPrevia = registro(payloadExistente?.capturaMaquina);
    const capturaNueva = registro(payloadNuevo.capturaMaquina);
    const payloadCombinado = {
      ...payloadNuevo,
      capturaMaquina: capturaNueva ?? capturaPrevia ?? null,
    };

    driver.run("UPDATE outbox SET payload_json = ? WHERE seq = ?", [
      sealField(driver, JSON.stringify(payloadCombinado)),
      existente.seq,
    ]);

    return getOutboxByKey(driver, key) ?? existente;
  });
}

export interface PendingZCapture {
  item: OutboxItem;
  registro: Record<string, unknown>;
  capturaMaquina: Record<string, unknown>;
}

/**
 * Busca la captura de maquina pendiente de un turno para reusarla cuando llega
 * el registro del Z. Solo mira filas no terminadas: una ya sincronizada no se
 * vuelve a combinar.
 */
export function findPendingZCapture(
  driver: SqlDriver,
  filter: { sesionCajaId?: string; fecha?: string },
): PendingZCapture | null {
  const filas = driver.all<{
    seq: number;
    kind: string;
    entityId: string | null;
    payloadJson: string;
    dependsOn: number | null;
    idempotencyKey: string;
    state: string;
    attempts: number;
    nextAttemptAt: string | null;
    lastError: string | null;
    createdAt: string;
  }>(
    `SELECT seq, kind, entity_id AS entityId, payload_json AS payloadJson,
            depends_on AS dependsOn, idempotency_key AS idempotencyKey, state, attempts,
            next_attempt_at AS nextAttemptAt, last_error AS lastError, created_at AS createdAt
       FROM outbox
      WHERE kind = 'z.report' AND state NOT IN ('done', 'conflict')
      ORDER BY seq DESC`,
  );

  for (const fila of filas) {
    const payload = parseJson(openField(driver, fila.payloadJson));
    const body = registro(payload);
    const reg = registro(body?.registro);
    const captura = registro(body?.capturaMaquina);

    if (reg === null || captura === null) {
      continue;
    }

    const sesion = texto(reg.sesion_caja_id) ?? texto(captura.sesion_caja_id);
    const fecha = texto(reg.fiscal_date) ?? texto(captura.fiscal_date);

    if (filter.sesionCajaId !== undefined && sesion !== filter.sesionCajaId) {
      continue;
    }

    if (filter.fecha !== undefined && fecha !== filter.fecha) {
      continue;
    }

    return {
      item: {
        seq: fila.seq,
        kind: "z.report",
        entityId: fila.entityId ?? "",
        payload,
        dependsOn: fila.dependsOn,
        idempotencyKey: fila.idempotencyKey,
        state: fila.state as OutboxItem["state"],
        attempts: fila.attempts,
        nextAttemptAt: fila.nextAttemptAt,
        lastError: fila.lastError,
        createdAt: fila.createdAt,
      },
      registro: reg,
      capturaMaquina: captura,
    };
  }

  return null;
}

function registro(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function texto(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const limpio = value.trim();
  return limpio === "" ? null : limpio;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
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
