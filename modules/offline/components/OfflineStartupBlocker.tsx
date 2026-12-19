"use client";

// Avisos de arranque robusto del POS offline (S26 / casos B7 y B2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// DOS BLOQUEOS QUE NUNCA PUEDEN SER SILENCIOSOS:
// 1. B7 — la base local fallo `integrity_check` al arrancar: la terminal quedo en
//    modo solo lectura. Se puede consultar y exportar el turno, no cobrar. Se
//    muestra el motivo tal como lo reporta el sidecar.
// 2. B2 — hay un comprobante impreso sin venta registrada. Mientras exista no se
//    cobra otra venta; se ofrecen las DOS salidas legales: enlazarlo a la venta
//    guardada que lleva ese id, o descartarlo con un motivo (que queda auditado).
//
// La decision NO se toma aca: el bloqueo real lo aplica el sidecar
// (`modules/offline/server/dispatch.ts`) y este componente solo lo muestra y
// ofrece las dos acciones.
//
// DONDE SE MONTA: en la pantalla de venta del POS (`modules/cash-register`), que
// esta fuera de las superficies de esta tarea; por eso el componente queda listo
// y sin montar, a la espera de una linea ahi (igual que `OfflineCloseBlocker`).
// El mensaje del bloqueo tambien viaja por `errorMessage` del store de caja al
// intentar cobrar, asi que el cajero nunca se queda sin aviso.
//
// S9/G1: en web no monta nada.

import { useState } from "react";
import { HiOutlineExclamationCircle, HiOutlineLink, HiOutlineLockClosed } from "react-icons/hi";

import { CAPABILITIES } from "../lib/platform.ts";
import { emitOffline } from "../lib/offline-events.ts";
import { discardSaleIntent, linkSaleIntent } from "../lib/sale-intent-client.ts";
import type { OfflineSaleIntentInfo } from "../lib/offline-status.ts";
import { useOfflineStatus } from "./useOfflineStatus.ts";

export default function OfflineStartupBlocker() {
  // S9/G1: en web no se monta nada, ni se evalua el estado.
  if (!CAPABILITIES.offline) return null;

  return <OfflineStartupBlockerActive />;
}

function OfflineStartupBlockerActive() {
  const status = useOfflineStatus();
  const readOnly = status?.readOnly ?? null;
  const saleIntent = status?.saleIntent ?? null;

  if (readOnly === null && saleIntent === null) return null;

  return (
    <div className="space-y-2">
      {readOnly !== null && <ReadOnlyNotice message={readOnly.message} details={readOnly.details} />}
      {saleIntent !== null && <SaleIntentNotice intent={saleIntent} />}
    </div>
  );
}

function ReadOnlyNotice({ message, details }: { message: string; details?: string[] }) {
  return (
    <div
      role="alert"
      className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <HiOutlineLockClosed size={16} className="mt-0.5 shrink-0 text-rose-600" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-[11px] font-black uppercase tracking-wider text-rose-800">
            Base local en modo solo lectura: no se puede cobrar
          </p>
          <p className="mt-1 text-[11px] font-medium leading-relaxed text-rose-900">{message}</p>
          {details !== undefined && details.length > 0 && (
            <p className="mt-1 break-words font-mono text-[10px] text-rose-700">{details[0]}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function SaleIntentNotice({ intent }: { intent: OfflineSaleIntentInfo }) {
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const resolver = async (accion: () => Promise<{ ok: boolean; message: string | null }>) => {
    setWorking(true);
    setMessage(null);

    try {
      const resultado = await accion();

      if (!resultado.ok) {
        setMessage(resultado.message ?? "No se pudo resolver el comprobante pendiente.");
        return;
      }

      // La intencion ya no existe: se relee la cola local ya mismo.
      emitOffline({ type: "tray-refresh" });
    } finally {
      setWorking(false);
    }
  };

  return (
    <div
      role="alert"
      className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <HiOutlineExclamationCircle size={16} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-[11px] font-black uppercase tracking-wider text-amber-800">
            Hay un comprobante impreso sin venta registrada
          </p>
          <p className="mt-1 text-[11px] font-medium leading-relaxed text-amber-900">
            La orden <span className="font-mono">{intent.orderId}</span> salió en papel pero no se
            guardó en la base local. No se puede cobrar otra venta hasta reconciliarla: enlázala a
            la venta guardada o descártala indicando el motivo. Consultar y exportar el turno sigue
            disponible.
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={working}
          onClick={() => void resolver(() => linkSaleIntent(intent.orderId))}
          className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-amber-800 transition-colors hover:border-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <HiOutlineLink size={13} aria-hidden="true" />
          Enlazar con la venta guardada
        </button>

        <input
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Motivo del descarte"
          aria-label="Motivo del descarte"
          className="min-w-[12rem] flex-1 rounded-xl border border-amber-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-amber-900"
        />
        <button
          type="button"
          disabled={working}
          onClick={() => void resolver(() => discardSaleIntent(intent.orderId, reason))}
          className="rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-amber-800 transition-colors hover:border-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Descartar con motivo
        </button>
      </div>

      {message !== null && (
        <p className="mt-2 text-[11px] font-bold text-rose-700">{message}</p>
      )}
    </div>
  );
}
