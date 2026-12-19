// Orquestador del ciclo de sincronizacion (D1 del traspaso).
//
// El motor (`runSyncCycle`), el transporte HTTP y la aplicacion de resultados
// existian y estaban probados, pero nada los llamaba: las ventas quedaban en la
// cola para siempre. Esto los une, guarda el token del agente para poder hablar
// con el backend sin request de por medio y corre solo cuando hay red.

import type { SqlDriver } from "../lib/db/driver.ts";
import type { Forwarder } from "./forward.ts";
import { getMeta, setMeta, getNumberMeta } from "../lib/repos/meta.ts";
import { isLeaseUsable, loadLease } from "../lib/repos/lease.ts";
import {
  clearCloseApprovalPending,
  loadCloseApprovalPending,
} from "../lib/repos/close-approval.ts";
import { closeApprovalResolved } from "../lib/close-approval.ts";
import { rearmStale } from "../lib/outbox/engine.ts";
import { emitOffline } from "../lib/offline-events.ts";
import { runSyncCycle, type SyncCycleSummary } from "../lib/sync/engine.ts";
import { wrapTransportWithEffects } from "../lib/sync/apply.ts";
import { createHttpTransport } from "./transport.ts";
import { refreshCatalog } from "./catalog-sync.ts";

/** Token del agente, tal como lo vio la ultima request autenticada. */
const TOKEN_KEY = "agent_token";
const TOKEN_AT_KEY = "agent_token_at";

export function saveAgentToken(driver: SqlDriver, token: string, nowIso = new Date().toISOString()): void {
  if (typeof token !== "string" || token.trim() === "") return;

  setMeta(driver, TOKEN_KEY, token);
  setMeta(driver, TOKEN_AT_KEY, nowIso);
}

export function loadAgentToken(driver: SqlDriver): string | null {
  const token = getMeta(driver, TOKEN_KEY);

  return token === null || token.trim() === "" ? null : token;
}

/** Cuando se guardo la ultima vez (para diagnostico del indicador). */
export function agentTokenAgeMs(driver: SqlDriver, nowMs = Date.now()): number | null {
  const at = getMeta(driver, TOKEN_AT_KEY);

  if (at === null) return null;

  const parsed = Date.parse(at);

  return Number.isFinite(parsed) ? nowMs - parsed : null;
}

export interface RunSyncOptions {
  /** Forwarder a usar. En produccion, el axios contra el backend; en tests, uno falso. */
  forwarder: Forwarder;
  maxItems?: number;
  now?: string;
}

/**
 * Corre un ciclo completo contra el backend.
 *
 * Sin token o sin lease no hace nada: el turno no tiene dueño y subir ventas
 * huerfanas es peor que esperar. Devuelve el resumen o `null` si no corrio.
 */
// Un solo ciclo en vuelo por base: el loop periodico y /offline/sync pueden
// coincidir, y dos ciclos solapados rearmarian filas en vuelo y duplicarian POSTs.
const inFlight = new WeakMap<object, Promise<SyncCycleSummary | null>>();

export function runOfflineSync(
  driver: SqlDriver,
  options: RunSyncOptions,
): Promise<SyncCycleSummary | null> {
  const existente = inFlight.get(driver);

  if (existente !== undefined) {
    return existente;
  }

  const promesa = runOfflineSyncOnce(driver, options).finally(() => {
    if (inFlight.get(driver) === promesa) {
      inFlight.delete(driver);
    }
  });

  inFlight.set(driver, promesa);

  return promesa;
}

async function runOfflineSyncOnce(
  driver: SqlDriver,
  options: RunSyncOptions,
): Promise<SyncCycleSummary | null> {
  const token = loadAgentToken(driver);
  const lease = loadLease(driver);

  if (token === null || lease === null) return null;

  const transport = createHttpTransport(
    options.forwarder,
    { headers: () => ({ Authorization: `Bearer ${token}` }) },
    { farmaciaId: lease.pharmacyId, sesionCajaId: lease.sesionCajaId },
  );

  const summary = await runSyncCycle(driver, wrapTransportWithEffects(transport, driver), {
    now: options.now,
    maxItems: options.maxItems,
  });

  await refreshPendingCloseApproval(driver, options.forwarder, token);

  // S22/E4: si una venta se confirmo, el stock del backend ya cambio. Se refresca
  // el catalogo por HTTP (con o sin broker MQTT conectado). Un fallo conserva el
  // snapshot anterior y no cambia el resultado del ciclo.
  if (summary.done > 0) {
    try {
      await refreshCatalog(driver, options.forwarder, {
        pharmacyId: lease.pharmacyId,
        headers: { Authorization: `Bearer ${token}` },
        now: options.now ?? new Date().toISOString(),
        forceFresh: true,
      });
    } catch {
      // Refresco best-effort: nunca convierte un ciclo exitoso en error.
    }
  }

  lastSummary = summary;
  lastRunAt = new Date().toISOString();
  emitOffline({ type: "sync-result", summary });

  return summary;
}

/**
 * C7: si hay un cierre aceptado esperando aprobación, consulta el estado de la
 * sesión al volver la red y limpia el pendiente cuando el supervisor resolvió.
 * Best-effort: un fallo de red no cambia el estado local ni el ciclo.
 */
async function refreshPendingCloseApproval(
  driver: SqlDriver,
  forwarder: Forwarder,
  token: string,
): Promise<void> {
  const pendiente = loadCloseApprovalPending(driver);
  if (pendiente === null) return;

  try {
    const respuesta = await forwarder.forward({
      url: "/admin/sesiones/" + encodeURIComponent(pendiente.sesionCajaId),
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });

    if (!respuesta.ok || respuesta.status !== 200) return;
    if (closeApprovalResolved(respuesta.body)) {
      clearCloseApprovalPending(driver);
      emitOffline({ type: "tray-refresh" });
    }
  } catch {
    // Se reintenta en el proximo ciclo de sincronizacion.
  }
}

let loopStarted = false;
let lastSummary: SyncCycleSummary | null = null;
let lastRunAt: string | null = null;

/** Ultimo resultado del ciclo, para el indicador. */
export function lastSyncSummary(): { summary: SyncCycleSummary | null; at: string | null } {
  return { summary: lastSummary, at: lastRunAt };
}

export interface BootSyncResult {
  /** Hay turno usable (token + lease vigente) y el ciclo quedo habilitado. */
  resumed: boolean;
  /** Filas que estaban en `syncing` y volvieron a `pending`. */
  rearmed: number;
  /** Este llamado encendio el loop (false si ya estaba corriendo o no aplica). */
  startedLoop: boolean;
}

/**
 * Arranque del sidecar tras un reinicio o reapertura sin internet (S21, B3/B4/B6).
 *
 * Cualquier request local lo invoca: si ya hay token guardado y un lease vigente,
 * las filas que quedaron colgadas en `syncing` se rearman y el loop de sync se
 * enciende una sola vez por proceso. Sin turno usable no toca la cola.
 */
export function resumeSyncForBoot(
  driver: SqlDriver,
  forwarder: Forwarder,
  options: { now?: string; intervalMs?: number } = {},
): BootSyncResult {
  const token = loadAgentToken(driver);
  const lease = loadLease(driver);
  const now = options.now ?? new Date().toISOString();

  if (token === null || lease === null || !isLeaseUsable(lease, now)) {
    return { resumed: false, rearmed: 0, startedLoop: false };
  }

  if (loopStarted) {
    return { resumed: true, rearmed: 0, startedLoop: false };
  }

  const rearmed = rearmStale(driver, now);
  ensureSyncLoop(driver, forwarder, options.intervalMs);

  return { resumed: true, rearmed, startedLoop: true };
}

/**
 * Loop periodico de sincronizacion. Se enciende una sola vez por proceso, al
 * abrir turno (cuando ya hay lease y token). Sin backend configurado no hace
 * nada: la caja sigue operando local.
 */
export function ensureSyncLoop(
  driver: SqlDriver,
  forwarder: Forwarder,
  intervalMs = 10_000,
): boolean {
  if (loopStarted) return true;

  loopStarted = true;

  const correr = async () => {
    try {
      // `runOfflineSync` guarda el ultimo resumen y publica `sync-result` (D11).
      await runOfflineSync(driver, { forwarder });
    } catch {
      // Un ciclo fallido se reintenta en el proximo; nunca tira la caja.
    }
  };

  const timer = setInterval(() => void correr(), intervalMs);
  // No mantiene vivo el proceso al cerrar la app.
  (timer as { unref?: () => void }).unref?.();

  void correr();

  return true;
}

/** Solo para tests: apaga el loop y limpia el ultimo resumen. */
export function resetSyncLoopForTests(): void {
  loopStarted = false;
  lastSummary = null;
  lastRunAt = null;
}

export function getNumberOrZero(driver: SqlDriver, key: string): number {
  return getNumberMeta(driver, key) ?? 0;
}
