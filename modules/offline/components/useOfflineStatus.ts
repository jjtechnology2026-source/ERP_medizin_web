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
import { subscribeOffline } from "../lib/offline-events.ts";
import {
  applyOfflineEvent,
  emptyOfflineStatus,
  mergeTraySnapshot,
  readOfflineTraySnapshot,
  type OfflineStatus,
} from "../lib/offline-status.ts";

/**
 * Cada cuanto se mira la cola local. Cinco segundos es lo que tarda el cajero en
 * volver a mirar el indicador; mas seguido solo gasta ciclos del WebView.
 */
export const OFFLINE_STATUS_POLL_MS = 5_000;

export function useOfflineStatus(): OfflineStatus | null {
  const [status, setStatus] = useState<OfflineStatus>(emptyOfflineStatus);

  useEffect(() => {
    if (!CAPABILITIES.offline) return;

    return subscribeOffline((event) => {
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
  }, []);

  return CAPABILITIES.offline ? status : null;
}
