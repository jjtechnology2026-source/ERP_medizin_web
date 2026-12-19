// Cliente de la UI contra las rutas locales del sidecar: sonda de conectividad y
// disparo del ciclo de sincronizacion (S21 / casos A7, D11 de
// `odd/tasks/pos-offline-desktop.md`).
//
// La UI NUNCA sale a internet por su cuenta: le pega al sidecar (`/api/offline`),
// que es el unico que conoce el backend. `?probe=1` es la sonda real del sidecar
// contra el backend; `SYNC_PATH` es el ciclo de sincronizacion a pedido.

import { SYNC_PATH } from "./gate.ts";
import { emitOffline, type OfflineEvent } from "./offline-events.ts";
import type { SyncCycleSummary } from "./sync/engine.ts";

export const OFFLINE_REQUEST_URL = "/api/offline";
export const PROBE_REQUEST_URL = "/api/offline?probe=1";
export const PROBE_BODY = { url: "/Rate", method: "GET" };

export interface SyncFetchResponse {
  ok: boolean;
  json(): Promise<unknown>;
}

export interface SyncFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export type SyncFetch = (
  url: string,
  init?: SyncFetchInit,
) => Promise<SyncFetchResponse>;

const JSON_HEADERS = { "Content-Type": "application/json" };

function defaultFetch(): SyncFetch {
  return fetch as unknown as SyncFetch;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function isSyncSummary(valor: unknown): valor is SyncCycleSummary {
  if (!esRegistro(valor)) return false;

  for (const campo of ["processed", "done", "incidents", "conflicts", "retried"]) {
    if (typeof valor[campo] !== "number") return false;
  }

  return typeof valor.stoppedBy === "string";
}

/**
 * Pregunta al sidecar si el backend responde (`?probe=1`).
 *
 * Devuelve `null` cuando no se pudo determinar (sidecar caido o respuesta
 * inesperada): el indicador conserva su estado en vez de inventar uno.
 */
export async function probeBackend(
  fetchImpl: SyncFetch = defaultFetch(),
): Promise<boolean | null> {
  try {
    const respuesta = await fetchImpl(PROBE_REQUEST_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(PROBE_BODY),
    });

    if (!respuesta.ok) return null;

    const cuerpo = (await respuesta.json()) as unknown;
    const datos = esRegistro(cuerpo) && esRegistro(cuerpo.data) ? cuerpo.data : null;
    const online = datos?.online;

    return typeof online === "boolean" ? online : null;
  } catch {
    return null;
  }
}

/** Fuerza un ciclo de sincronizacion en el sidecar y devuelve su resumen. */
export async function requestSyncCycle(
  fetchImpl: SyncFetch = defaultFetch(),
): Promise<SyncCycleSummary | null> {
  try {
    const respuesta = await fetchImpl(OFFLINE_REQUEST_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ url: SYNC_PATH, method: "POST" }),
    });

    if (!respuesta.ok) return null;

    const cuerpo = (await respuesta.json()) as unknown;
    const datos = esRegistro(cuerpo) ? cuerpo.data : null;

    return isSyncSummary(datos) ? datos : null;
  } catch {
    return null;
  }
}

let activeSync: Promise<SyncCycleSummary | null> | null = null;

/**
 * Corre un ciclo a pedido y publica el resumen como `sync-result`.
 *
 * Varias superficies (indicador, bandeja, cierre) comparten el hook de estado,
 * asi que las llamadas concurrentes se coalescen en un solo ciclo: el sidecar no
 * recibe tres pedidos por la misma venta.
 */
export async function triggerSyncCycle(
  fetchImpl: SyncFetch = defaultFetch(),
  emit: (event: OfflineEvent) => void = emitOffline,
): Promise<SyncCycleSummary | null> {
  if (activeSync !== null) {
    return activeSync;
  }

  const run = (async () => {
    const summary = await requestSyncCycle(fetchImpl);

    if (summary !== null) {
      emit({ type: "sync-result", summary });
    }

    return summary;
  })();

  activeSync = run;

  try {
    return await run;
  } finally {
    if (activeSync === run) {
      activeSync = null;
    }
  }
}
