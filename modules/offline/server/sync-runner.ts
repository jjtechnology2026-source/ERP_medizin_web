// Orquestador del ciclo de sincronizacion (D1 del traspaso).
//
// El motor (`runSyncCycle`), el transporte HTTP y la aplicacion de resultados
// existian y estaban probados, pero nada los llamaba: las ventas quedaban en la
// cola para siempre. Esto los une, guarda el token del agente para poder hablar
// con el backend sin request de por medio y corre solo cuando hay red.

import type { SqlDriver } from "../lib/db/driver.ts";
import type { Forwarder } from "./forward.ts";
import { getMeta, setMeta, getNumberMeta } from "../lib/repos/meta.ts";
import { loadLease } from "../lib/repos/lease.ts";
import { runSyncCycle, type SyncCycleSummary } from "../lib/sync/engine.ts";
import { wrapTransportWithEffects } from "../lib/sync/apply.ts";
import { createHttpTransport } from "./transport.ts";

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
export async function runOfflineSync(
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

  return runSyncCycle(driver, wrapTransportWithEffects(transport, driver), {
    now: options.now,
    maxItems: options.maxItems,
  });
}

let loopStarted = false;
let lastSummary: SyncCycleSummary | null = null;
let lastRunAt: string | null = null;

/** Ultimo resultado del ciclo, para el indicador. */
export function lastSyncSummary(): { summary: SyncCycleSummary | null; at: string | null } {
  return { summary: lastSummary, at: lastRunAt };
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
      const summary = await runOfflineSync(driver, { forwarder });

      if (summary !== null) {
        lastSummary = summary;
        lastRunAt = new Date().toISOString();
      }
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
