"use client";

// S4 (`odd/tasks/pos-offline-desktop.md`): el cierre de caja exige internet.
//
// Se monta en la pantalla de cierre y decide solo: lee el estado local del turno
// y, si el cierre esta bloqueado, muestra el cartel con el motivo exacto y la
// salida. La pantalla no tiene que calcular nada ni saber de la cola.
//
// En web no monta nada (S9/G1).

import { CAPABILITIES } from "../lib/platform.ts";
import { closeGuard } from "../lib/close-guard.ts";
import OfflineCloseBlocker from "./OfflineCloseBlocker.tsx";
import { useOfflineStatus } from "./useOfflineStatus.ts";

interface OfflineCloseGateProps {
  /** Reintento del cierre; normalmente es la misma accion del boton de cerrar. */
  onRetry?: () => void;
}

export default function OfflineCloseGate({ onRetry }: OfflineCloseGateProps) {
  const status = useOfflineStatus();

  if (!CAPABILITIES.offline || status === null) return null;

  // `zPending` y `uncountedNegatives` llegan del snapshot local del sidecar
  // (status.ts): el veredicto usa los cinco bloqueos de §11 y la lista de
  // pendientes/conflictos se muestra con id y monto, no solo con conteos.
  const summary = {
    pending: status.counts.pending,
    zPending: status.counts.zPending ?? 0,
    offline: status.offline,
  };

  const verdict = closeGuard({
    ...summary,
    conflicts: status.counts.conflicts,
    uncountedNegatives: status.counts.uncountedNegatives ?? 0,
  });

  if (verdict.canClose) return null;

  return (
    <OfflineCloseBlocker
      summary={summary}
      openConflicts={status.counts.conflicts}
      uncountedNegatives={status.counts.uncountedNegatives ?? 0}
      items={status.items}
      onRetry={onRetry}
    />
  );
}
