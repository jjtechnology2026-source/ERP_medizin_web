"use client";

// Indicador del estado offline de la terminal (S2, S9 / casos A3, A4, G1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Tres estados y nada mas: en linea, sin conexion (guardando local) y
// sincronizando, con el contador de pendientes al lado. El estado sale del hook
// (`useOfflineStatus`), que escucha el bus y sondea la cola LOCAL: este componente
// no habla con la red ni abre la base.
//
// S9/G1: en la web no monta NADA. El corte se hace con un componente envoltorio y
// no con un `if` adentro, para que en web ni siquiera se ejecuten los hooks ni los
// efectos del hijo.
//
// El aviso de "necesita internet" vive aca porque el navbar es el unico punto
// global que esta tarea puede tocar: montarlo en cada pantalla seria repetirlo
// cinco veces.

import { HiOutlineClipboardList, HiOutlineCloudUpload, HiOutlineExclamationCircle } from "react-icons/hi";

import { cn } from "@/modules/core/utils/ui";
import { CAPABILITIES } from "../lib/platform.ts";
import { describePending, resolveStatusView, type OfflineStatusView } from "../lib/offline-status.ts";
import OfflineNeedsInternetDialog from "./OfflineNeedsInternetDialog.tsx";
import OfflineUpdateBadge from "./OfflineUpdateBadge.tsx";
import { useOfflineStatus } from "./useOfflineStatus.ts";

/** Clases completas por estado: Tailwind no compone nombres dinamicos. */
const TONE: Record<OfflineStatusView["key"], string> = {
  online: "bg-emerald-50 text-emerald-700 border-emerald-200",
  syncing: "bg-sky-50 text-sky-700 border-sky-200",
  offline: "bg-amber-50 text-amber-700 border-amber-200",
};

const DOT: Record<OfflineStatusView["key"], string> = {
  online: "bg-emerald-500",
  syncing: "bg-sky-500 animate-pulse",
  offline: "bg-amber-500",
};

export default function OfflineStatusBadge() {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflineStatusBadgeActive />;
}

function OfflineStatusBadgeActive() {
  const status = useOfflineStatus();

  if (status === null) return null;

  const view = resolveStatusView(status);
  const pendientes = status.counts.pending;
  const conflictos = status.counts.conflicts;

  return (
    <>
      <div className="flex items-center gap-1.5">
        <div
          className={cn(
            "flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider select-none",
            TONE[view.key],
          )}
          title={`${view.label} · ${view.detail}`}
          role="status"
          aria-live="polite"
        >
          <span className={cn("size-1.5 rounded-full", DOT[view.key])} aria-hidden="true" />
          {view.label}
        </div>

        {/* A3: el contador de lo que falta subir convive con el indicador. */}
        {pendientes > 0 && (
          <div
            className="flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2 py-1.5 text-[10px] font-black text-slate-600"
            title={`${describePending(status.counts)} de sincronizar`}
          >
            <HiOutlineCloudUpload size={13} className="text-slate-400" aria-hidden="true" />
            {pendientes}
          </div>
        )}

        {/* H4: un conflicto no se resuelve reintentando: se ve y se atiende. */}
        {conflictos > 0 && (
          <div
            className="flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-2 py-1.5 text-[10px] font-black text-rose-700"
            title={`${conflictos} ${conflictos === 1 ? "venta en conflicto" : "ventas en conflicto"}: lo resuelve un supervisor`}
          >
            <HiOutlineExclamationCircle size={13} aria-hidden="true" />
            {conflictos}
          </div>
        )}

        {/* S11: incidentes de stock negativo del turno. */}
        {status.counts.incidents > 0 && (
          <div
            className="hidden xl:flex items-center gap-1 rounded-xl border border-amber-200 bg-amber-50 px-2 py-1.5 text-[10px] font-black text-amber-700"
            title="Ventas aplicadas con stock negativo: el lote se cuenta antes del cierre"
          >
            <HiOutlineClipboardList size={13} aria-hidden="true" />
            {status.counts.incidents}
          </div>
        )}

        {/* E5: el ERP cambio precios o stock mientras el POS estaba offline. */}
        {(status.counts.catalogChanges ?? 0) > 0 && (
          <div
            className="hidden xl:flex items-center gap-1 rounded-xl border border-sky-200 bg-sky-50 px-2 py-1.5 text-[10px] font-black text-sky-700"
            title="El ERP cambió precios o stock mientras la caja estaba sin conexión: la diferencia quedó auditada"
          >
            <HiOutlineClipboardList size={13} aria-hidden="true" />
            {status.counts.catalogChanges}
          </div>
        )}

        {/* S28/F6: la aplicacion es anterior al `min_app_version` del lease. La
            terminal no vende sin red hasta actualizar; el mensaje completo dice
            que version se exige y como actualizar. */}
        {status.appVersionBlock != null && (
          <div
            role="alert"
            className="flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-2 py-1.5 text-[10px] font-black text-rose-700"
            title={status.appVersionBlock.message}
          >
            <HiOutlineExclamationCircle size={13} aria-hidden="true" />
            Actualiza la aplicación ({status.appVersionBlock.currentVersion} →{" "}
            {status.appVersionBlock.requiredVersion})
          </div>
        )}

        {/* S28/F1/F5: estado de la actualizacion del ejecutable. En web el
            componente no monta nada. */}
        <OfflineUpdateBadge />
      </div>

      <OfflineNeedsInternetDialog notice={status.notice} />
    </>
  );
}
