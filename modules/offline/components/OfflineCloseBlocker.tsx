"use client";

// Bloqueo del cierre de caja offline (S4 / casos C1, C9 de
// `odd/tasks/pos-offline-desktop.md` y §11 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// Que hace: cuando el turno no se puede cerrar, muestra POR QUE con la ruta de
// salida de §11 (reintentar, exportar el turno, llamar a soporte). El veredicto NO
// se decide aca: sale de `closeGuard`/`canClose`, que es puro y esta probado.
//
// DONDE SE MONTA: en la pantalla de cierre de caja (`modules/cierre-caja`), que esta
// fuera de las superficies de esta tarea; por eso el componente queda listo y sin
// montar, a la espera de una linea en esa pantalla.
//
// S9/G1: en web no monta nada.

import { HiOutlineCheckCircle, HiOutlineExclamationCircle, HiOutlineRefresh } from "react-icons/hi";

import { CAPABILITIES } from "../lib/platform.ts";
import { CLOSE_REASON_LABELS, canClose, type CloseSummary } from "../lib/close-guard.ts";
import type { OfflineTrayItem, OfflineUncountedLot } from "../lib/offline-status.ts";
import OfflineLotCounts from "./OfflineLotCounts.tsx";
import { toPendingRows } from "../lib/pending-items.ts";

export interface OfflineCloseBlockerProps {
  /** Resumen del turno que ya calculo la pantalla de cierre. */
  summary: CloseSummary;
  /** Conflictos sin resolver del turno (H4). */
  openConflicts: number;
  /** Lotes con stock negativo sin conteo fisico (§6.3). */
  uncountedNegatives: number;
  /** Detalle accionable de esos lotes: producto, lote y orden (S11). */
  uncountedLots?: readonly OfflineUncountedLot[];
  /** Filas locales del turno para listar pendientes y conflictos con id y monto. */
  items?: readonly OfflineTrayItem[];
  /** Reintento del cierre. Sin esto, la salida es esperar la conexion. */
  onRetry?: () => void;
}

export default function OfflineCloseBlocker(props: OfflineCloseBlockerProps) {
  // S9/G1: en web no se monta nada, ni se evalua el veredicto.
  if (!CAPABILITIES.offline) return null;

  return <OfflineCloseBlockerActive {...props} />;
}

function OfflineCloseBlockerActive({
  summary,
  openConflicts,
  uncountedNegatives,
  uncountedLots,
  items,
  onRetry,
}: OfflineCloseBlockerProps) {
  const veredicto = canClose(summary, openConflicts, uncountedNegatives);
  const filas = toPendingRows(items ?? []).filter(
    (fila) => fila.state === "pending" || fila.state === "conflict",
  );

  // Un turno cerrable no necesita cartel: la pantalla de cierre ya muestra lo suyo.
  if (veredicto.canClose) {
    return (
      <div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2.5">
        <HiOutlineCheckCircle size={16} className="shrink-0 text-emerald-600" aria-hidden="true" />
        <p className="text-[11px] font-bold text-emerald-800">
          El turno está sincronizado: se puede cerrar la caja.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
      <div className="flex items-start gap-2">
        <HiOutlineExclamationCircle size={16} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-[11px] font-black uppercase tracking-wider text-amber-800">
            No se puede cerrar la caja todavía
          </p>
          <ul className="mt-1.5 space-y-1">
            {veredicto.reasons.map((razon) => (
              <li key={razon} className="text-[11px] font-medium leading-relaxed text-amber-900">
                · {CLOSE_REASON_LABELS[razon]}
              </li>
            ))}
          </ul>

          {filas.length > 0 && (
            <div className="mt-2 rounded-xl border border-amber-200 bg-white/70 px-2.5 py-2">
              <p className="text-[10px] font-black uppercase tracking-wider text-amber-700">
                Pendientes y conflictos del turno
              </p>
              <ul className="mt-1 space-y-0.5">
                {filas.map((fila) => (
                  <li
                    key={fila.orderId}
                    className="flex items-center justify-between gap-2 text-[10px] font-bold text-amber-900"
                  >
                    <span className="truncate font-mono" title={fila.orderId}>
                      {fila.orderId}
                    </span>
                    <span className="shrink-0 font-mono">{fila.amount}</span>
                    <span className="shrink-0 uppercase">{fila.stateLabel}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {(uncountedLots?.length ?? 0) > 0 && (
        <div className="mt-3">
          <OfflineLotCounts lots={uncountedLots ?? []} />
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          disabled={onRetry === undefined}
          title={onRetry === undefined ? "Vuelve a intentarlo cuando vuelva la conexión" : "Reintentar el cierre"}
          className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-amber-800 transition-colors hover:border-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <HiOutlineRefresh size={13} aria-hidden="true" />
          Reintentar
        </button>

        {/* §11: las otras dos salidas son exportar el turno y llamar a soporte. */}
        <span className="text-[10px] font-bold text-amber-700">
          También puedes exportar el turno o llamar a soporte: nada de lo que está guardado se pierde.
        </span>
      </div>
    </div>
  );
}
