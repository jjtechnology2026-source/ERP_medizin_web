// Motor del outbox del POS offline (S2, S6, S8 / casos A6, B3, B4, B6, C2, D12 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo es SOLO almacenamiento: mueve filas de `outbox` y no habla con la
// red, no arma temporizadores ni decide cuando reintentar por su cuenta. La
// orquestacion (push, confirm, circuit breaker, batch) es de T7.
//
// Reglas que implementa (§7.1, §7.2):
//
// 1. FIFO por `seq`. El orden de seleccion es siempre ascendente y nunca se
//    reordena por estado, intentos ni hora. `depends_on` es el unico mecanismo
//    para exigir que algo corra despues de otra cosa (ventas -> transacciones ->
//    arqueo -> Z -> cierre).
// 2. Idempotencia por `idempotency_key`. Reencolar la misma operacion (doble clic,
//    reintento tras timeout, rearme tras crash) devuelve la fila que ya existe con
//    el mismo `seq`. Nunca falla ni duplica (A6, D12).
// 3. `claim` es la guarda contra el doble envio: solo una llamada puede llevar una
//    fila de `pending|failed` a `syncing` (A6).
// 4. `markFailed` programa el reintento con backoff exponencial + jitter, con tope
//    de 5 minutos por intento.
// 5. `rearmStale` devuelve a `pending` las filas que quedaron en `syncing` por un
//    corte de luz, un kill o un reinicio de Windows (B3, B4, B6). Es lo primero que
//    hace T7 al arrancar.

import type { SqlDriver } from "../db/driver.ts";
import { openField, sealField } from "../db/field-crypto.ts";
import { recordApplied } from "../repos/inbox.ts";

/** Tipos de operacion de la cola (§5.1). */
export type OutboxKind = "order.created" | "transaccion" | "arqueo" | "z.report" | "cierre";

/**
 * Estados de una fila:
 * - `pending`: lista para enviarse.
 * - `syncing`: reclamada, en vuelo. Si el proceso muere aqui, `rearmStale` la
 *   devuelve a `pending` (B3, B4, B6).
 * - `done`: confirmada por el backend.
 * - `failed`: fallo el intento; se reintenta cuando vence `next_attempt_at`.
 * - `conflict`: la rechazo el backend o no cuadra con el servidor; la resuelve un
 *   humano, no el reintento automatico (H4).
 * - `blocked`: escrita pero todavia NO enviable. La usa la reserva de la
 *   devolucion (D5): la fila `devolucion:<orderId>` nace `blocked` y solo pasa a
 *   `pending` cuando el backend acepta la nota de credito (`releaseBlocked`), asi
 *   un ciclo de sincronizacion no puede empujar una devolucion sin su nota. El
 *   turno en `CIERRE_PENDIENTE` (C2) es el otro uso reservado.
 */
export type OutboxState = "pending" | "syncing" | "done" | "failed" | "conflict" | "blocked";

export interface OutboxItem {
  seq: number;
  kind: OutboxKind;
  entityId: string;
  payload: unknown;
  dependsOn: number | null;
  idempotencyKey: string;
  state: OutboxState;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
}

/** Base del backoff exponencial: el primer reintento espera ~1 s. */
const BACKOFF_BASE_MS = 1_000;

/**
 * TOPE del backoff: 5 minutos por reintento.
 *
 * Por que 5 minutos: mas corto y el POS martilla un backend caido toda la tarde;
 * mas largo y una venta puede quedarse horas sin subir mientras el turno esta por
 * cerrar. Con el tope, un turno offline largo se recupera en minutos despues de
 * reconectar, y el arqueo (que espera a las ventas) no se queda detras de un
 * backoff de horas.
 */
const BACKOFF_CAP_MS = 300_000;

/**
 * Proporcion del retraso que se recorta por jitter. El jitter solo ACORTA (entre
 * 80 % y 100 % del techo): nunca alarga, para que el tope sea un tope real.
 */
const BACKOFF_JITTER = 0.2;

const KINDS: readonly OutboxKind[] = [
  "order.created",
  "transaccion",
  "arqueo",
  "z.report",
  "cierre",
];

/**
 * Columnas de la fila, calificadas con el alias de la tabla. Hace falta porque
 * `nextRunnable` une `outbox` consigo misma para mirar la dependencia.
 */
function columnas(alias: string): string {
  return `
    ${alias}.seq AS seq,
    ${alias}.kind AS kind,
    ${alias}.entity_id AS entityId,
    ${alias}.payload_json AS payloadJson,
    ${alias}.depends_on AS dependsOn,
    ${alias}.idempotency_key AS idempotencyKey,
    ${alias}.state AS state,
    ${alias}.attempts AS attempts,
    ${alias}.next_attempt_at AS nextAttemptAt,
    ${alias}.last_error AS lastError,
    ${alias}.created_at AS createdAt`;
}

interface OutboxRow {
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
}

interface EnqueueInput {
  kind: OutboxKind;
  entityId: string;
  payload: unknown;
  idempotencyKey: string;
  dependsOn?: number | null;
  /**
   * Estado inicial de la fila. Por defecto `pending` (enviable ya). `blocked`
   * escribe la fila sin dejarla enviable: la suelta `releaseBlocked`.
   */
  state?: "pending" | "blocked";
  now?: string;
}

/**
 * Encola una operacion.
 *
 * `idempotencyKey` es unica por operacion: es la misma clave que manda el backend
 * (A6, D12). `dependsOn` es la fila que tiene que estar `done` antes de enviar
 * esta.
 *
 * Idempotente por `idempotency_key`: si la clave ya existe devuelve la fila
 * guardada, con su `seq`, su estado y sus intentos. Es lo que impide que un doble
 * clic o un reintento ciego dupliquen la venta en el backend (D12, A6).
 *
 * `dependsOn` tiene que apuntar a una fila existente: una dependencia mal escrita
 * dejaria la cola trabada para siempre, y ese error se avisa aqui y no tres horas
 * despues en la caja.
 */
export function enqueue(driver: SqlDriver, input: EnqueueInput): OutboxItem {
  const kind = assertKind(input.kind);

  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.trim() === "") {
    throw new Error("enqueue necesita una idempotencyKey no vacia");
  }

  if (typeof input.entityId !== "string" || input.entityId.trim() === "") {
    throw new Error("enqueue necesita un entityId no vacio");
  }

  const createdAt = canonical(input.now ?? new Date().toISOString());
  const dependsOn = input.dependsOn ?? null;
  const state = input.state ?? "pending";

  if (state !== "pending" && state !== "blocked") {
    throw new Error(`estado inicial de outbox invalido: ${JSON.stringify(state)}`);
  }

  return driver.transaction(() => {
    const existing = getOutboxByKey(driver, input.idempotencyKey);

    if (existing !== null) {
      return existing;
    }

    if (dependsOn !== null) {
      assertDependencia(driver, dependsOn);
    }

    driver.run(
      `INSERT INTO outbox (kind, entity_id, payload_json, depends_on, idempotency_key, state,
         attempts, next_attempt_at, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)`,
      [
        kind,
        input.entityId,
        sealField(driver, JSON.stringify(input.payload ?? null)),
        dependsOn,
        input.idempotencyKey,
        state,
        createdAt,
      ],
    );

    const stored = getOutboxByKey(driver, input.idempotencyKey);

    if (stored === null) {
      throw new Error(`la operacion ${input.idempotencyKey} no se guardo en el outbox`);
    }

    return stored;
  });
}

/**
 * Siguiente fila enviable en `now`, o `null` si no hay nada que hacer ahora.
 *
 * Candidata: `pending` o `failed`, con `next_attempt_at` nulo o ya vencido, y con
 * su `depends_on` (si tiene) en `done`. Entre las candidatas se devuelve la de
 * menor `seq`: el orden es FIFO estricto y no se reordena por estado ni por
 * intentos.
 *
 * Dos consecuencias, deliberadas:
 * - Una fila con la dependencia sin cumplir NUNCA se devuelve; se sigue escaneando
 *   hacia adelante, porque la fila de la que depende tambien esta en la cola y hay
 *   que dejarla correr (si no, la cadena no arranca nunca).
 * - Una fila en backoff no se devuelve antes de hora, pero tampoco frena a las que
 *   estan detras y ya vencieron: el orden entre operaciones independientes lo
 *   garantiza `depends_on`, que es como §7.1 encadena arqueo, Z y cierre.
 */
export function nextRunnable(driver: SqlDriver, now: string): OutboxItem | null {
  const at = canonical(now);

  const row = driver.get<OutboxRow>(
    `SELECT ${columnas("candidata")}
       FROM outbox candidata
       LEFT JOIN outbox dependencia ON dependencia.seq = candidata.depends_on
      WHERE candidata.state IN ('pending', 'failed')
        AND (candidata.next_attempt_at IS NULL OR candidata.next_attempt_at <= ?)
        AND (candidata.depends_on IS NULL OR dependencia.seq IS NULL OR dependencia.state = 'done')
        AND (
          candidata.kind NOT IN ('transaccion', 'arqueo', 'z.report', 'cierre')
          OR NOT EXISTS (
            SELECT 1 FROM outbox anterior
             WHERE anterior.seq < candidata.seq
               AND anterior.kind IN ('order.created', 'transaccion')
               AND anterior.state <> 'done'
          )
        )
      ORDER BY candidata.seq ASC
      LIMIT 1`,
    [at],
  );

  return row === undefined ? null : toItem(driver, row);
}

/**
 * Reclama una fila para enviarla: `pending|failed -> syncing`.
 *
 * Devuelve `false` si la fila no existe, ya esta `syncing` (otro la tiene), ya
 * termino, o todavia no le toca (`next_attempt_at` en el futuro). Es la guarda
 * contra el doble envio: el segundo intento de la misma fila no pasa (A6).
 */
export function claim(driver: SqlDriver, seq: number, now: string): boolean {
  const at = canonical(now);

  return driver.transaction(() => {
    const row = driver.get<{ state: string; nextAttemptAt: string | null }>(
      "SELECT state, next_attempt_at AS nextAttemptAt FROM outbox WHERE seq = ?",
      [seq],
    );

    if (row === undefined) {
      return false;
    }

    if (row.state !== "pending" && row.state !== "failed") {
      return false;
    }

    if (row.nextAttemptAt !== null && row.nextAttemptAt > at) {
      return false;
    }

    driver.run("UPDATE outbox SET state = 'syncing' WHERE seq = ? AND state IN ('pending', 'failed')", [
      seq,
    ]);

    const after = driver.get<{ state: string }>("SELECT state FROM outbox WHERE seq = ?", [seq]);

    return after !== undefined && after.state === "syncing";
  });
}

/**
 * Marca la fila como enviada y confirmada. Con `response`, guarda la respuesta en
 * el inbox, para que un reinicio no la vuelva a aplicar (A6).
 *
 * Ojo: `done` significa "el backend confirmo el estado real", no "el HTTP devolvio
 * 200" (§7.3). Quien la marca es T7, despues del confirm.
 */
export function markDone(driver: SqlDriver, seq: number, response?: unknown): void {
  driver.transaction(() => {
    const row = driver.get<{ idempotencyKey: string }>(
      "SELECT idempotency_key AS idempotencyKey FROM outbox WHERE seq = ?",
      [seq],
    );

    if (row === undefined) {
      throw new Error(`markDone: no existe la fila ${seq} del outbox`);
    }

    driver.run(
      "UPDATE outbox SET state = 'done', next_attempt_at = NULL, last_error = NULL WHERE seq = ?",
      [seq],
    );

    if (response !== undefined) {
      recordApplied(driver, row.idempotencyKey, response);
    }
  });
}

/**
 * Registra un intento fallido: suma `attempts`, guarda el error y programa el
 * reintento con backoff exponencial + jitter, con tope de 5 minutos.
 *
 * La fila queda en `failed`, o sea sigue en la cola: `nextRunnable` la devuelve
 * cuando vence `next_attempt_at`.
 */
const RETRY_AFTER_CAP_MS = 3_600_000;

export function markFailed(
  driver: SqlDriver,
  seq: number,
  error: string,
  now: string,
  retryAfterMs?: number,
): void {
  const at = canonical(now);

  driver.transaction(() => {
    const row = driver.get<{ attempts: number }>("SELECT attempts FROM outbox WHERE seq = ?", [seq]);

    if (row === undefined) {
      throw new Error(`markFailed: no existe la fila ${seq} del outbox`);
    }

    const attempts = row.attempts + 1;
    const esperaServidor =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(Math.round(retryAfterMs), RETRY_AFTER_CAP_MS)
        : null;
    const nextAttemptAt = new Date(
      Date.parse(at) + (esperaServidor ?? backoffDelayMs(attempts)),
    ).toISOString();

    driver.run(
      "UPDATE outbox SET state = 'failed', attempts = ?, last_error = ?, next_attempt_at = ? WHERE seq = ?",
      [attempts, error, nextAttemptAt, seq],
    );
  });
}

/**
 * Marca la fila como conflicto: la resuelve una persona desde la bandeja, no el
 * reintento automatico (H4). Sigue contando como pendiente del turno, asi que
 * bloquea el cierre con su detalle (C1).
 */
export function markConflict(driver: SqlDriver, seq: number, reason: string): void {
  driver.transaction(() => {
    const row = driver.get<{ seq: number }>("SELECT seq FROM outbox WHERE seq = ?", [seq]);

    if (row === undefined) {
      throw new Error(`markConflict: no existe la fila ${seq} del outbox`);
    }

    driver.run(
      "UPDATE outbox SET state = 'conflict', next_attempt_at = NULL, last_error = ? WHERE seq = ?",
      [reason, seq],
    );
  });
}

/**
 * Rearma la fila en `conflict` de una entidad para que el ciclo la vuelva a
 * intentar (S16: Completar reenvia la MISMA orden, sin ruta nueva en el backend).
 *
 * Vuelve a `pending` con `attempts = 0` y `next_attempt_at = NULL`. El ultimo
 * error se conserva como rastro de por que habia quedado en conflicto.
 *
 * Solo mueve filas en `conflict`: una fila `done` ya esta confirmada por el
 * backend y rearmarla duplicaria una operacion cerrada. Si no existe la fila o
 * no esta en conflicto, lanza: el llamador no puede creer que rearmo algo que no
 * paso.
 */
export function rearmConflict(driver: SqlDriver, entityId: string, now: string): void {
  canonical(now);

  if (typeof entityId !== "string" || entityId.trim() === "") {
    throw new Error("rearmConflict necesita un entityId no vacio");
  }

  driver.transaction(() => {
    const filas = driver.all<{ seq: number; state: string }>(
      "SELECT seq, state FROM outbox WHERE entity_id = ? ORDER BY seq ASC",
      [entityId],
    );

    if (filas.length === 0) {
      throw new Error(`rearmConflict: no existe una fila del outbox para ${entityId}`);
    }

    if (!filas.some((fila) => fila.state === "conflict")) {
      throw new Error(
        `rearmConflict: la fila de ${entityId} no esta en conflict (estado: ${filas
          .map((fila) => fila.state)
          .join(", ")})`,
      );
    }

    driver.run(
      "UPDATE outbox SET state = 'pending', attempts = 0, next_attempt_at = NULL WHERE entity_id = ? AND state = 'conflict'",
      [entityId],
    );
  });
}

/**
 * Suelta una fila en `blocked` para que el ciclo de sincronizacion pueda enviarla
 * (D5: la reserva de la devolucion solo viaja cuando el backend ya acepto la nota
 * de credito). La fila pasa a `pending` con `next_attempt_at = NULL`.
 *
 * Solo mueve `blocked`: una fila ya enviada o en vuelo no se toca. Si la fila no
 * existe o no esta en `blocked` lanza, porque el llamador no puede creer que
 * solto algo que no estaba.
 */
export function releaseBlocked(driver: SqlDriver, seq: number): void {
  driver.transaction(() => {
    const row = driver.get<{ state: string }>("SELECT state FROM outbox WHERE seq = ?", [seq]);

    if (row === undefined) {
      throw new Error(`releaseBlocked: no existe la fila ${seq} del outbox`);
    }

    if (row.state !== "blocked") {
      throw new Error(`releaseBlocked: la fila ${seq} no esta en blocked (estado: ${row.state})`);
    }

    driver.run(
      "UPDATE outbox SET state = 'pending', next_attempt_at = NULL WHERE seq = ? AND state = 'blocked'",
      [seq],
    );
  });
}

/**
 * Rearma las filas que quedaron en `syncing`: un corte de luz, un kill desde el
 * administrador de tareas o un reinicio de Windows las deja ahi (B3, B4, B6).
 *
 * Vuelven a `pending` con `nextAttemptAt = NULL` (listas ya) y conservan sus
 * intentos, porque el reintento va a ser idempotente del otro lado. Devuelve
 * cuantas movio; 0 significa que no habia nada colgado.
 *
 * `now` se valida para que un reloj ilegible no pase inadvertido al arranque; el
 * rearme no depende de la hora porque no programa espera.
 */
export function rearmStale(driver: SqlDriver, now: string): number {
  canonical(now);

  return driver.transaction(() => {
    const pending = driver.get<{ total: number }>(
      "SELECT count(*) AS total FROM outbox WHERE state = 'syncing'",
    );
    const total = pending === undefined ? 0 : pending.total;

    if (total === 0) {
      return 0;
    }

    driver.run(
      "UPDATE outbox SET state = 'pending', next_attempt_at = NULL WHERE state = 'syncing'",
    );

    return total;
  });
}

/**
 * Cuantas operaciones siguen pendientes de sincronizar: todo lo que no esta
 * `done`, incluidos `failed`, `conflict` y `blocked`.
 *
 * Es el contador que la UI muestra como "N pendientes" y el que bloquea el cierre
 * (C1): una fila en conflicto necesita a una persona, no es ruido para esconder.
 */
export function pendingCount(driver: SqlDriver): number {
  const row = driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM outbox WHERE state <> 'done'",
  );

  return row === undefined ? 0 : row.total;
}

/**
 * Retraso del reintento numero `attempts` (1 = primer fallo), en milisegundos.
 *
 * Exponencial desde 1 s (`1 s, 2 s, 4 s, ...`), con tope de 5 minutos, recortado
 * por un jitter de hasta 20 % hacia abajo. El jitter evita que varias terminales
 * reconectadas a la vez reintenten en el mismo instante; el recorte es hacia abajo
 * para que el tope se cumpla siempre.
 */
export function backoffDelayMs(attempts: number): number {
  const intento = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 1;
  // El exponente se acota antes de multiplicar: 2 ** 60 desborda la aritmetica util.
  const exponente = Math.min(intento - 1, 20);
  const techo = Math.min(BACKOFF_BASE_MS * 2 ** exponente, BACKOFF_CAP_MS);
  const factor = 1 - Math.random() * BACKOFF_JITTER;

  return Math.min(BACKOFF_CAP_MS, Math.round(techo * factor));
}

/**
 * Ultima fila de la cola (`MAX(seq)`), o `null` si la cola esta vacia.
 *
 * La usan las operaciones que tienen que viajar detras de todo lo pendiente
 * (arqueo, Z, cierre) como `depends_on`.
 */
export function lastOutboxSeq(driver: SqlDriver): number | null {
  const fila = driver.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM outbox");

  return fila?.seq ?? null;
}

/** Fila del outbox por su clave de idempotencia, o `null` si no existe. */
export function getOutboxByKey(driver: SqlDriver, idempotencyKey: string): OutboxItem | null {
  const row = driver.get<OutboxRow>(
    `SELECT ${columnas("outbox")} FROM outbox WHERE idempotency_key = ?`,
    [idempotencyKey],
  );

  return row === undefined ? null : toItem(driver, row);
}

function assertDependencia(driver: SqlDriver, dependsOn: number): void {
  const row = driver.get<{ seq: number }>("SELECT seq FROM outbox WHERE seq = ?", [dependsOn]);

  if (row === undefined) {
    throw new Error(
      `la dependencia ${dependsOn} no existe en el outbox: la fila quedaria bloqueada para siempre`,
    );
  }
}

function assertKind(kind: OutboxKind): OutboxKind {
  if (!KINDS.includes(kind)) {
    throw new Error(`tipo de operacion desconocido: ${JSON.stringify(kind)}. Validos: ${KINDS.join(", ")}`);
  }

  return kind;
}

function toItem(driver: SqlDriver, row: OutboxRow): OutboxItem {
  return {
    seq: row.seq,
    kind: assertKind(row.kind as OutboxKind),
    entityId: row.entityId ?? "",
    payload: parseJson(openField(driver, row.payloadJson)),
    dependsOn: row.dependsOn,
    idempotencyKey: row.idempotencyKey,
    state: row.state as OutboxState,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Una fila con el JSON roto no puede romper el arranque del turno: se devuelve
    // el texto crudo y el conflicto lo resuelve la bandeja.
    return raw;
  }
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el outbox: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
