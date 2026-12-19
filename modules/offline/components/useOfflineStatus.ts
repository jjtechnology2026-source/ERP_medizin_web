"use client";

// Hook del estado offline de la terminal (S2, S9 / caso G1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// DOS FUENTES, NINGUNA REMOTA:
// 1. El bus de eventos: lo que la terminal acaba de ver (una venta guardada local,
//    un aviso de "necesita internet", un ciclo de sincronizacion). Es inmediato y
//    funciona aunque el sidecar no este disponible.
// 2. El lector local de la cola (`readOfflineTraySnapshot`), que se sondea cada
//    pocos segundos. Es LOCAL: no hay ninguna llamada a internet desde aca, y
//    mientras no haya lector registrado no hay lectura ninguna.
//
// En web el hook se llama (las reglas de los hooks no se rompen) pero no registra
// efectos ni devuelve estado: los componentes que lo usan ya se auto-excluyen con
// `CAPABILITIES.offline` (G1).

import { useEffect, useState } from "react";

import { CAPABILITIES } from "../lib/platform.ts";
import { LOCAL_STATUS_PATH } from "../lib/gate.ts";
import { emitOffline, subscribeOffline } from "../lib/offline-events.ts";
import {
  applyOfflineEvent,
  emptyOfflineStatus,
  mergeTraySnapshot,
  readOfflineTraySnapshot,
  registerOfflineTrayReader,
  syncResultEventFrom,
  type OfflineStatus,
  type OfflineTraySnapshot,
} from "../lib/offline-status.ts";
import {
  initialProbeState,
  recordProbeOutcome,
  type ProbeState,
} from "../lib/connectivity-probe.ts";
import { probeBackend, triggerSyncCycle } from "../lib/sync-client.ts";

/**
 * Cada cuanto se mira la cola local. Cinco segundos es lo que tarda el cajero en
 * volver a mirar el indicador; mas seguido solo gasta ciclos del WebView.
 */
export const OFFLINE_STATUS_POLL_MS = 5_000;

/** Cada cuanto se pregunta al sidecar si el backend responde (A7, D11). */
export const OFFLINE_PROBE_INTERVAL_MS = 5_000;

/**
 * Lee la cola real desde el sidecar (`/api/offline`, ruta local de estado).
 *
 * Es una lectura al propio sidecar por loopback, no a internet: la terminal
 * sigue funcionando sin red. Cualquier fallo devuelve `null` y el indicador se
 * queda con lo que ya sabe, en vez de mostrar numeros inventados.
 */
async function leerEstadoLocal(): Promise<OfflineTraySnapshot | null> {
  try {
    const respuesta = await fetch("/api/offline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: LOCAL_STATUS_PATH, method: "GET" }),
    });

    if (!respuesta.ok) return null;

    const cuerpo: unknown = await respuesta.json();
    const datos = (cuerpo as { data?: unknown } | null)?.data;

    if (typeof datos !== "object" || datos === null) return null;

    const { items, counts, uncountedLots, lastSync, readOnly, saleIntent, closePending, leaseTrust, appVersionBlock } =
      datos as Partial<OfflineTraySnapshot>;

    if (!Array.isArray(items) || typeof counts !== "object" || counts === null) return null;

    return {
      items,
      counts,
      ...(uncountedLots !== undefined ? { uncountedLots } : {}),
      ...(lastSync !== undefined ? { lastSync } : {}),
      // S26: el modo solo lectura (B7) y la intencion de venta sin resolver (B2)
      // los decide el sidecar; la UI solo los muestra.
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(saleIntent !== undefined ? { saleIntent } : {}),
      // C2: turno pendiente de cierre (el envio del cierre no confirmo).
      ...(closePending !== undefined ? { closePending } : {}),
      // S27/H2: el ancla de confianza del lease tambien lo decide el sidecar.
      ...(leaseTrust !== undefined ? { leaseTrust } : {}),
      // S28/F6: el corte por `min_app_version` del lease firmado.
      ...(appVersionBlock !== undefined ? { appVersionBlock } : {}),
    };
  } catch {
    return null;
  }
}

// El monitor de sonda y de reconexion es compartido por todas las superficies
// que montan el hook (indicador, bandeja, cierre): un solo intervalo y un solo
// listener de `online` por WebView.
let probeConsumers = 0;
let probeTimer: ReturnType<typeof setInterval> | null = null;
let probeState: ProbeState = initialProbeState();
let onlineListener: (() => void) | null = null;
let lastSyncResultSeenAt: string | null = null;

async function runProbe(): Promise<void> {
  const reachable = await probeBackend();

  // Sin respuesta del sidecar no se inventa conectividad.
  if (reachable === null) return;

  const next = recordProbeOutcome(probeState, reachable);
  const changed = next.online !== probeState.online;
  probeState = next;

  if (changed) {
    emitOffline({ type: "connectivity", offline: !next.online });
  }
}

function acquireMonitor(): () => void {
  probeConsumers += 1;

  if (probeConsumers === 1) {
    probeState = initialProbeState();
    lastSyncResultSeenAt = null;

    void runProbe();
    probeTimer = setInterval(() => void runProbe(), OFFLINE_PROBE_INTERVAL_MS);

    if (typeof window !== "undefined") {
      onlineListener = () => {
        // El evento `online` del navegador solo adelanta la sonda y el ciclo; la
        // verdad la decide el backend a traves del sidecar (A7).
        void runProbe();
        void triggerSyncCycle();
      };
      window.addEventListener("online", onlineListener);
    }
  }

  return () => {
    probeConsumers = Math.max(0, probeConsumers - 1);

    if (probeConsumers === 0) {
      if (probeTimer !== null) {
        clearInterval(probeTimer);
        probeTimer = null;
      }

      if (onlineListener !== null && typeof window !== "undefined") {
        window.removeEventListener("online", onlineListener);
      }

      onlineListener = null;
    }
  };
}

export function useOfflineStatus(): OfflineStatus | null {
  const [status, setStatus] = useState<OfflineStatus>(emptyOfflineStatus);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    return subscribeOffline((event) => {
      if (event.type === "tray-refresh") {
        // Una salida legal escribio en la cola local: se relee ya mismo.
        setRefreshTick((previo) => previo + 1);
        return;
      }

      if (event.type === "order-saved-local") {
        // S21: tras encolar una venta se dispara un ciclo ya mismo. Si sigue sin
        // red, el resumen del ciclo vuelve a marcar el indicador sin conexion.
        void triggerSyncCycle();
      }

      setStatus((previo) => {
        try {
          return applyOfflineEvent(previo, event);
        } catch {
          // Un evento con contadores corruptos no puede tumbar el indicador: se
          // conserva el ultimo estado bueno.
          return previo;
        }
      });
    });
  }, []);

  // El lector de la cola lo sirve el sidecar. Se registra una sola vez y se
  // quita al desmontar: sin esto el sondeo no lee nada (el puerto devuelve null).
  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    registerOfflineTrayReader(leerEstadoLocal);

    return () => registerOfflineTrayReader(null);
  }, []);

  // Sonda periodica con histeresis y disparo del sync al recuperar conectividad.
  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    return acquireMonitor();
  }, []);

  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    let vivo = true;

    const sondear = async () => {
      const snapshot = await readOfflineTraySnapshot();

      if (!vivo || snapshot === null) {
        return;
      }

      // D11/S21: el loop del sidecar deja su ultimo resumen en el snapshot; se
      // convierte en `sync-result` una sola vez para actualizar el indicador.
      const { event, seenAt } = syncResultEventFrom(snapshot.lastSync, lastSyncResultSeenAt);

      if (event !== null) {
        lastSyncResultSeenAt = seenAt;
        emitOffline(event);
      }

      setStatus((previo) => {
        try {
          return mergeTraySnapshot(previo, snapshot);
        } catch {
          return previo;
        }
      });
    };

    void sondear();
    const timer = setInterval(() => void sondear(), OFFLINE_STATUS_POLL_MS);

    return () => {
      vivo = false;
      clearInterval(timer);
    };
  }, [refreshTick]);

  return CAPABILITIES.offline ? status : null;
}
