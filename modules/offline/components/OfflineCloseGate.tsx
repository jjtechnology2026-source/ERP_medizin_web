"use client";

// S4 (`odd/tasks/pos-offline-desktop.md`): el cierre de caja exige internet.
//
// Se monta en la pantalla de cierre y decide solo: lee el estado local del turno
// y, si el cierre esta bloqueado, muestra el cartel con el motivo exacto y la
// salida. La pantalla no tiene que calcular nada ni saber de la cola.
//
// En web no monta nada (S9/G1).

import { CAPABILITIES } from "../lib/platform.ts";
import { CIERRE_PENDIENTE_MESSAGE, closeGuard } from "../lib/close-guard.ts";
import { CLOSE_APPROVAL_PENDING_MESSAGE } from "../lib/close-approval.ts";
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

  const closePending = status.closePending ?? null;
  const closeApprovalPending = status.closeApprovalPending ?? null;

  if (verdict.canClose && closePending === null && closeApprovalPending === null) return null;

  return (
    <>
      {/* C2: el cierre se inicio y su envio no confirmo. El turno no vende mas:
          solo sincroniza y reintenta. */}
      {closePending !== null && (
        <div
          role="alert"
          data-code="CIERRE_PENDIENTE"
          className="mb-2 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3"
        >
          <p className="text-[11px] font-black uppercase tracking-wider text-amber-800">
            CIERRE_PENDIENTE
          </p>
          <p className="mt-1 text-[11px] font-medium leading-relaxed text-amber-900">
            {CIERRE_PENDIENTE_MESSAGE}
          </p>
          {closePending.lastError !== null && (
            <p className="mt-1 break-words text-[10px] font-bold text-amber-700">
              Ultimo envio: {closePending.lastError}
            </p>
          )}
        </div>
      )}

      {closeApprovalPending !== null && (
        <div
          role="alert"
          data-code="CIERRE_APROBACION_PENDIENTE"
          className="mb-2 rounded-2xl border border-blue-300 bg-blue-50 px-4 py-3"
        >
          <p className="text-[11px] font-black uppercase tracking-wider text-blue-800">
            CIERRE PENDIENTE DE APROBACIÓN
          </p>
          <p className="mt-1 text-[11px] font-medium leading-relaxed text-blue-900">
            {CLOSE_APPROVAL_PENDING_MESSAGE}
          </p>
        </div>
      )}

      {!verdict.canClose && (
        <OfflineCloseBlocker
          summary={summary}
          openConflicts={status.counts.conflicts}
          uncountedNegatives={status.counts.uncountedNegatives ?? 0}
          uncountedLots={status.uncountedLots ?? []}
          items={status.items}
          onRetry={onRetry}
        />
      )}
    </>
  );
}
