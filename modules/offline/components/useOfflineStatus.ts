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
import { subscribeOffline } from "../lib/offline-events.ts";
import {
  applyOfflineEvent,
  emptyOfflineStatus,
  mergeTraySnapshot,
  readOfflineTraySnapshot,
  registerOfflineTrayReader,
  type OfflineStatus,
  type OfflineTraySnapshot,
} from "../lib/offline-status.ts";

/**
 * Cada cuanto se mira la cola local. Cinco segundos es lo que tarda el cajero en
 * volver a mirar el indicador; mas seguido solo gasta ciclos del WebView.
 */
export const OFFLINE_STATUS_POLL_MS = 5_000;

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

    const { items, counts } = datos as Partial<OfflineTraySnapshot>;

    if (!Array.isArray(items) || typeof counts !== "object" || counts === null) return null;

    return { items, counts };
  } catch {
    return null;
  }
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

  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    let vivo = true;

    const sondear = async () => {
      const snapshot = await readOfflineTraySnapshot();

      if (!vivo || snapshot === null) {
        return;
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
