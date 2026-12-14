"use client";

// Bandeja de pendientes del turno (S2, S11 / casos C1, E2, H4 de
// `odd/tasks/pos-offline-desktop.md` y §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// Que muestra: las ventas que todavia no volvieron al backend, los conflictos que
// necesita resolver una persona y los incidentes de stock negativo del turno. Cada
// fila lleva id, monto, hora y estado, en el orden de la cola (FIFO).
//
// QUE NO HACE: resolver. Las tres salidas legales de §6.3 (completar, sustituir,
// anular con devolucion) se muestran deshabilitadas con su motivo porque el lado
// del backend es de T9 y la anulacion de una venta ya facturada nunca se hace en
// local (D5). Un boton que no hace nada es peor que uno apagado que explica por que.
//
// PERMISO (H4): un agente sin permiso de caja no abre la bandeja; solo un
// supervisor resuelve conflictos. Se cierra con `canOpenTray`.
//
// S9/G1: en web no monta nada.

import { useState } from "react";
import {
  HiOutlineClipboardList,
  HiOutlineExclamationCircle,
  HiOutlineLockClosed,
  HiOutlineX,
} from "react-icons/hi";

import { cn } from "@/modules/core/utils/ui";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { CAPABILITIES } from "../lib/platform.ts";
import { describePending } from "../lib/offline-status.ts";
import { LEGAL_EXITS, canOpenTray, toPendingRows } from "../lib/pending-items.ts";
import { useOfflineStatus } from "./useOfflineStatus.ts";

export default function OfflinePendingPanel() {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflinePendingPanelActive />;
}

function OfflinePendingPanelActive() {
  const status = useOfflineStatus();
  const permits = useAuthStore((state) => state.profile?.permits);
  const [abierta, setAbierta] = useState(false);

  if (status === null) return null;

  const puedeAbrir = canOpenTray(permits);
  const pendientes = status.counts.pending;
  const filas = toPendingRows(status.items);

  return (
    <>
      <button
        type="button"
        onClick={() => setAbierta(true)}
        disabled={!puedeAbrir}
        title={
          puedeAbrir
            ? "Bandeja de pendientes del turno"
            : "Solo un supervisor puede abrir la bandeja de pendientes"
        }
        className={cn(
          "flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors",
          puedeAbrir
            ? "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900"
            : "cursor-not-allowed border-slate-100 bg-slate-50 text-slate-300",
        )}
      >
        {puedeAbrir ? (
          <HiOutlineClipboardList size={14} aria-hidden="true" />
        ) : (
          <HiOutlineLockClosed size={14} aria-hidden="true" />
        )}
        {describePending(status.counts)}
        {status.counts.conflicts > 0 && (
          <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[9px] font-black text-rose-700">
            {status.counts.conflicts}
          </span>
        )}
      </button>

      {abierta && (
        <div
          className="fixed inset-0 z-[160] flex justify-end bg-slate-900/30 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="offline-bandeja-titulo"
        >
          <div className="animate-in fade-in slide-in-from-right-4 flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
              <div>
                <h2 id="offline-bandeja-titulo" className="text-sm font-black text-slate-800">
                  Pendientes del turno
                </h2>
                <p className="mt-0.5 text-[11px] font-medium text-slate-400">
                  {describePending(status.counts)} de sincronizar
                  {status.counts.conflicts > 0
                    ? ` · ${status.counts.conflicts} en conflicto`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAbierta(false)}
                aria-label="Cerrar bandeja"
                className="rounded-xl p-1.5 text-slate-300 transition-colors hover:bg-slate-50 hover:text-slate-500"
              >
                <HiOutlineX size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4">
              {filas.length === 0 ? (
                <p className="rounded-2xl border border-slate-100 bg-slate-50/70 px-4 py-6 text-center text-xs font-bold text-slate-400">
                  No hay ventas esperando sincronizarse en esta terminal.
                </p>
              ) : (
                <ul className="space-y-2">
                  {filas.map((fila) => (
                    <li
                      key={fila.orderId}
                      className="rounded-2xl border border-slate-100 bg-white px-3 py-2.5 shadow-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[10px] font-bold text-slate-500" title={fila.orderId}>
                          {fila.orderId}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-[9px] font-black uppercase tracking-wider",
                            fila.state === "conflict"
                              ? "bg-rose-50 text-rose-700"
                              : "bg-sky-50 text-sky-700",
                          )}
                        >
                          {fila.stateLabel}
                        </span>
                      </div>
                      <div className="mt-1 flex items-baseline justify-between gap-2">
                        <span className="text-sm font-black tabular-nums text-slate-800">{fila.amount}</span>
                        <span className="text-[10px] font-bold tabular-nums text-slate-400">{fila.time}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {/* S11/E2: el negativo auditado no se esconde, se cuenta antes del cierre. */}
              {status.counts.incidents > 0 && (
                <div className="mt-4 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2.5">
                  <HiOutlineExclamationCircle size={16} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
                  <p className="text-[11px] font-bold leading-relaxed text-amber-800">
                    {status.counts.incidents}{" "}
                    {status.counts.incidents === 1 ? "venta se aplicó" : "ventas se aplicaron"} con stock
                    negativo en el servidor. El lote se cuenta antes de cerrar la caja.
                  </p>
                </div>
              )}

              <div className="mt-5">
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Salidas legales de una venta en conflicto
                </p>
                <div className="mt-2 space-y-2">
                  {LEGAL_EXITS.map((salida) => (
                    <div key={salida.id}>
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        title={salida.disabledReason}
                        className="flex w-full items-center justify-between rounded-xl border border-slate-100 bg-slate-50 px-3 py-2 text-left text-[11px] font-black text-slate-400 disabled:cursor-not-allowed"
                      >
                        {salida.label}
                        <HiOutlineLockClosed size={13} aria-hidden="true" />
                      </button>
                      <p className="mt-1 px-1 text-[10px] font-medium leading-relaxed text-slate-400">
                        {salida.disabledReason}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <p className="border-t border-slate-100 px-5 py-3 text-[10px] font-medium leading-relaxed text-slate-400">
              Se actualiza con la cola local de esta terminal. Nada se pierde si se cierra la
              aplicación: el turno sigue guardado acá.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
