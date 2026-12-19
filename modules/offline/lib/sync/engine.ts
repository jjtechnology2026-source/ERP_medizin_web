// Motor de sincronizacion del POS offline (S2, S11 / casos A6, A8, C2, C9, D9, E2,
// E5, B3, B4 de `odd/tasks/pos-offline-desktop.md`).
//
// DOS FASES, NO UNA (§7.3). El pipeline de venta del backend es desacoplado:
// `insertorder` persiste la orden y responde 200 aunque el descuento de stock falle
// despues. Por eso un `ok` del push NO sincroniza nada: la fila del outbox se marca
// `done` solo cuando `confirm` devuelve el estado REAL de la operacion, mapeado con
// `classifySyncOutcome` (`applied` -> `synced`, `rejected_no_stock` ->
// `synced_incident`, S11).
//
// SIN RED, SIN TIMERS, SIN RELOJ PROPIO. Todo el IO entra por el `SyncTransport`
// inyectado y la hora por `options.now`, asi que el ciclo es determinista y se
// prueba con un transporte falso. El backoff no se espera aqui: lo programa
// `markFailed` del outbox y lo respeta `nextRunnable`.
//
// CORTES (§7.1, C2). Un fallo de red corta el ciclo: se volvio a caer la conexion y
// no tiene sentido quemar intentos de la cola entera contra un backend
// inalcanzable. Un conflicto tambien lo corta: bloquea el cierre del turno y
// necesita a una persona, no puede quedar salteado como si la cola siguiera limpia.

import type { SqlDriver } from "../db/driver.ts";
import {
  claim,
  markConflict,
  markDone,
  markFailed,
  nextRunnable,
  rearmStale,
  type OutboxItem,
} from "../outbox/engine.ts";
import { getLocalOrder, setOrderStatus } from "../repos/orders.ts";
import { logSync } from "../repos/sync-log.ts";
import { classifySyncOutcome } from "../stock.ts";

/** Fallo de la fase de push. `ok: false` siempre trae alguna de las otras vias. */
export interface PushResult {
  ok: boolean;
  status?: number;
  response?: unknown;
  errorKind?: "network" | "server" | "auth" | "rejected";
  message?: string;
  /** Retardo pedido por el servidor (`Retry-After`) en milisegundos. */
  retryAfterMs?: number;
}

/**
 * Estado real de la operacion en el backend (§7.3).
 * `pending` significa "todavia no termino": se reintenta, no se clasifica.
 */
export interface ConfirmResult {
  status: "applied" | "rejected_no_stock" | "conflict" | "pending";
  detail?: string;
  /** El backend aplicó la venta con stock negativo auditado. */
  negativeStock?: boolean;
  /** El cierre fue aceptado y quedó pendiente de aprobación del supervisor. */
  closeApprovalPending?: boolean;
}

/**
 * Transporte HTTP del POS (T8 lo implementa contra el backend). Es la unica salida
 * del motor: nada de `fetch` ni de red dentro de este modulo.
 */
export interface SyncTransport {
  push(item: OutboxItem): Promise<PushResult>;
  confirm(item: OutboxItem, push: PushResult): Promise<ConfirmResult>;
}

/**
 * Resultado del ciclo. La UI lo usa para el indicador y la bandeja (§7.1).
 * - `processed`: operaciones intentadas en este ciclo.
 * - `done`: filas cerradas (incluye los incidentes de S11).
 * - `incidents`: subconjunto de `done` aplicado con stock negativo auditado.
 * - `conflicts`: filas que necesitan a una persona.
 * - `retried`: filas que volvieron a la cola con backoff.
 * - `stoppedBy`: `empty` (nada que enviar), `max` (tope del lote), `network` (red
 *   caida), `conflict` (conflicto sin resolver), `not-due` (hay cola pero en
 *   backoff o esperando dependencia).
 */
export interface SyncCycleSummary {
  processed: number;
  done: number;
  incidents: number;
  conflicts: number;
  retried: number;
  stoppedBy: "empty" | "max" | "network" | "conflict" | "not-due";
}

/** §7.1: lote maximo por ciclo si la terminal no configura otro. */
export const DEFAULT_MAX_ITEMS = 25;

/** Rechazos definitivos: reintentarlos no arregla nada (§7.4). */
const NON_RETRYABLE_STATUSES: readonly number[] = [400, 403, 409];

/** Fallos transitorios: la fila se reintenta con backoff y el ciclo sigue (§7.1). */
const RETRYABLE_STATUSES: readonly number[] = [408, 429];

/**
 * Corre un ciclo de sincronizacion.
 *
 * 1. Rearma las filas que quedaron en `syncing` por un corte de luz, un kill o un
 *    reinicio de Windows (B3, B4), antes de mirar la cola.
 * 2. Toma como maximo `maxItems` filas en FIFO estricto por `seq` (§7.1). Las
 *    dependencias sin cumplir no se devuelven: `nextRunnable` sigue de largo.
 * 3. Por cada fila: push, y si el push no falla, confirm. Solo el confirm cierra la
 *    fila (§7.3).
 * 4. Nunca lanza por culpa del transporte: el fallo se reporta en el resumen y en
 *    la fila.
 */
export async function runSyncCycle(
  driver: SqlDriver,
  transport: SyncTransport,
  options: { now?: string; maxItems?: number } = {},
): Promise<SyncCycleSummary> {
  const now = canonical(options.now ?? new Date().toISOString());
  const maxItems = normalizeMaxItems(options.maxItems);

  // B3/B4: primero se rescata lo que quedo a mitad de envio; si no, esas filas no
  // se enviarian nunca mas (solo `pending|failed` son candidatas).
  rearmStale(driver, now);

  const summary: SyncCycleSummary = {
    processed: 0,
    done: 0,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  };

  while (true) {
    if (summary.processed >= maxItems) {
      summary.stoppedBy = stopReason(driver, now);
      return summary;
    }

    const candidata = nextRunnable(driver, now);

    if (candidata === null) {
      summary.stoppedBy = stopReason(driver, now);
      return summary;
    }

    // Guarda contra el doble envio (A6): si otro consumidor la reclamo entre la
    // lectura y el UPDATE, no hay nada que hacer con ella en este ciclo.
    if (!claim(driver, candidata.seq, now)) {
      summary.stoppedBy = "not-due";
      return summary;
    }

    // El transporte ve la fila en vuelo, no el estado anterior al reclamo.
    const item: OutboxItem = { ...candidata, state: "syncing" };
    summary.processed += 1;

    const push = await pushDe(transport, item);
    bitacora(driver, now, "push", item, push.ok ? "ok" : "error", push.ok ? null : describirFallo(push));

    if (!push.ok) {
      const corte = resolverFalloDePush(driver, item, push, now, summary);

      if (corte !== null) {
        summary.stoppedBy = corte;
        return summary;
      }

      continue;
    }

    let confirm: ConfirmResult;

    try {
      confirm = await transport.confirm(item, push);
    } catch (error) {
      // No sabemos el estado real y la operacion es idempotente del otro lado: se
      // reintenta mas tarde y NUNCA se marca `done` a ciegas (§7.3). Se corta
      // porque un confirm interrumpido es, casi siempre, la red que se cayo otra vez.
      markFailed(driver, item.seq, `confirm interrumpido: ${mensajeDe(error)}`, now);
      summary.retried += 1;
      bitacora(driver, now, "confirm", item, "error", mensajeDe(error));
      summary.stoppedBy = "network";

      return summary;
    }

    bitacora(driver, now, "confirm", item, confirm.status, confirm.detail ?? null);

    const corte = resolverConfirmacion(driver, item, push, confirm, now, summary);

    if (corte !== null) {
      summary.stoppedBy = corte;
      return summary;
    }
  }
}

/** Resultado del push, con la excepcion del transporte convertida en fallo de red. */
async function pushDe(transport: SyncTransport, item: OutboxItem): Promise<PushResult> {
  try {
    return await transport.push(item);
  } catch (error) {
    // Un transporte que lanza es un fallo de red hasta que se demuestre lo
    // contrario: se reintenta mas tarde y no se quema la cola por detras.
    return {
      ok: false,
      errorKind: "network",
      message: `excepcion del transporte: ${mensajeDe(error)}`,
    };
  }
}

/**
 * Decide que hacer con un push fallido.
 *
 * Devuelve el motivo de corte cuando hay que parar el ciclo, o `null` cuando la
 * fila se reintenta y el ciclo puede seguir con la siguiente.
 */
function resolverFalloDePush(
  driver: SqlDriver,
  item: OutboxItem,
  push: PushResult,
  now: string,
  summary: SyncCycleSummary,
): "network" | "conflict" | null {
  const detalle = describirFallo(push);

  // A6: sin red. Backoff y alto: reintentar el resto solo quema intentos.
  if (push.errorKind === "network") {
    markFailed(driver, item.seq, `red: ${detalle}`, now);
    summary.retried += 1;

    return "network";
  }

  // A9: un 401 es sesion vencida, no un rechazo de la venta. Se reintenta con
  // backoff y se corta el ciclo, sin convertir la venta cobrada en conflicto.
  if (push.errorKind === "auth") {
    markFailed(driver, item.seq, `sesion: ${detalle}`, now, push.retryAfterMs);
    summary.retried += 1;

    return "network";
  }

  // Un rechazo de negocio sin status tambien es definitivo: va a la bandeja.
  if (push.errorKind === "rejected" || esRechazoDefinitivo(push.status)) {
    const motivo = `rechazado: ${detalle}`;

    markConflict(driver, item.seq, motivo);

    // La venta local tiene que quedar en conflicto tambien: la bandeja, sus
    // salidas legales y el contador de conflictos del cierre leen el estado de
    // la orden, no el del outbox. Sin esto un rechazo 4xx dejaba la orden en
    // `pending`, la bandeja en 0 conflictos y el cierre sin bloquearse.
    if (item.kind === "order.created" && getLocalOrder(driver, item.entityId) !== null) {
      setOrderStatus(driver, item.entityId, "conflict", { lastError: motivo });
    }

    summary.conflicts += 1;

    // C2: el conflicto no se saltea. Corta el ciclo y bloquea el cierre hasta que
    // una persona lo resuelva.
    return "conflict";
  }

  // 408, 429, 5xx, `errorKind: "server"` y cualquier fallo sin diagnostico claro:
  // transitorio. Una venta no puede frenar a las de atras por un 503 pasajero.
  markFailed(
    driver,
    item.seq,
    `${esTransitorio(push.status) ? "servidor" : "fallo"}: ${detalle}`,
    now,
    push.retryAfterMs,
  );
  summary.retried += 1;

  return null;
}

/**
 * Decide que hacer con el estado real que devolvio el confirm.
 *
 * Devuelve el motivo de corte (`conflict`) o `null` para seguir con la siguiente.
 */
function resolverConfirmacion(
  driver: SqlDriver,
  item: OutboxItem,
  push: PushResult,
  confirm: ConfirmResult,
  now: string,
  summary: SyncCycleSummary,
): "conflict" | null {
  // §7.3: `pending` no es un resultado final. Se reintenta; jamas se marca `done`.
  if (confirm.status === "pending") {
    markFailed(
      driver,
      item.seq,
      `confirmacion pendiente: ${confirm.detail ?? "el backend todavia no termino"}`,
      now,
    );
    summary.retried += 1;

    return null;
  }

  if (confirm.status === "conflict") {
    markConflict(
      driver,
      item.seq,
      confirm.detail ?? "conflicto de sincronizacion: lo resuelve la bandeja",
    );
    summary.conflicts += 1;

    return "conflict";
  }

  // Solo queda `applied` o `rejected_no_stock`. La respuesta del push se guarda en
  // el inbox: un reinicio no vuelve a aplicar el mismo resultado (A6).
  const resultado = classifySyncOutcome(confirm);

  markDone(driver, item.seq, push.response);
  summary.done += 1;

  if (resultado === "synced_incident") {
    // S11/E2: la venta se aplico con negativo auditado. No es conflicto, pero el
    // turno tiene que enterarse: la bandeja de inventario y el conteo antes del
    // cierre dependen de este contador.
    summary.incidents += 1;
  }

  return null;
}

/**
 * Motivo del corte cuando el ciclo no puede seguir enviando.
 *
 * `max` solo se reporta si de verdad queda algo enviable AHORA (el lote nos corto);
 * si no, la cola esta `empty` (nada automatico pendiente: solo `done`, `conflict` o
 * `blocked`) o `not-due` (hay filas en backoff o con la dependencia sin cumplir).
 */
function stopReason(driver: SqlDriver, now: string): "empty" | "max" | "not-due" {
  if (nextRunnable(driver, now) !== null) {
    return "max";
  }

  const encoladas = driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM outbox WHERE state IN ('pending', 'failed')",
  );

  return (encoladas?.total ?? 0) > 0 ? "not-due" : "empty";
}

function esRechazoDefinitivo(status: number | undefined): boolean {
  if (typeof status !== "number") {
    return false;
  }

  if (NON_RETRYABLE_STATUSES.includes(status)) {
    return true;
  }

  // El resto de los 4xx (401, 404, 422, ...) tampoco mejora reintentando: el
  // problema es lo que se manda o quien lo manda. Solo 408 y 429 son transitorios.
  return status >= 400 && status < 500 && !RETRYABLE_STATUSES.includes(status);
}

function esTransitorio(status: number | undefined): boolean {
  if (typeof status !== "number") {
    return false;
  }

  return RETRYABLE_STATUSES.includes(status) || (status >= 500 && status <= 599);
}

function describirFallo(push: PushResult): string {
  const partes: string[] = [];

  if (typeof push.status === "number") {
    partes.push(`HTTP ${push.status}`);
  }

  if (push.errorKind !== undefined) {
    partes.push(push.errorKind);
  }

  if (push.message !== undefined && push.message !== "") {
    partes.push(push.message);
  }

  return partes.length > 0 ? partes.join(" · ") : "fallo sin detalle";
}

/**
 * Deja la traza del intento en `sync_log` (§7.1: el cajero y el soporte tienen que
 * poder ver que se mando y como salio, sin depender de la red).
 *
 * La bitacora es diagnostico, no la cola: un fallo al escribirla no puede romper la
 * sincronizacion, asi que se ignora en silencio y la fila del outbox ya cuenta el
 * estado real.
 */
function bitacora(
  driver: SqlDriver,
  now: string,
  phase: "push" | "confirm",
  item: OutboxItem,
  outcome: string,
  error: string | null,
): void {
  try {
    logSync(driver, {
      at: now,
      phase,
      kind: item.kind,
      outcome,
      payloadExcerpt: extracto(item.payload),
      error,
    });
  } catch {
    // La traza es diagnostico: no tumba el ciclo ni la venta.
  }
}

function extracto(payload: unknown): string {
  let raw: string;

  try {
    raw = JSON.stringify(payload ?? null);
  } catch {
    return "[payload no serializable]";
  }

  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
}

function mensajeDe(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function normalizeMaxItems(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_ITEMS;
  }

  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`maxItems tiene que ser un entero mayor o igual a 1, llego ${value}`);
  }

  return value;
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en la sincronizacion: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
