"use client";

// Aviso de "esto necesita internet" y de "no hay turno abierto" (S2, S4 / casos
// A1, C1, C8, D4, D5, D6 de `odd/tasks/pos-offline-desktop.md`).
//
// Nombra la operacion y dice que hacer (`describeNotice`), porque un "error de
// red" generico deja al cajero sin salida: no sabe si puede seguir vendiendo, si
// tiene que esperar o si tiene que llamar a un supervisor.
//
// S9/G1: en web no monta nada. El componente no escucha el bus: recibe el aviso ya
// calculado desde el indicador, que es quien tiene el estado.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { HiOutlineExclamationCircle, HiOutlineLockClosed, HiOutlineX } from "react-icons/hi";

import { CAPABILITIES } from "../lib/platform.ts";
import { describeNotice, type OfflineNotice } from "../lib/offline-status.ts";

export default function OfflineNeedsInternetDialog({ notice }: { notice: OfflineNotice | null }) {
  // S9/G1: en web no se monta nada.
  if (!CAPABILITIES.offline) return null;

  return <OfflineNeedsInternetDialogActive notice={notice} />;
}

function OfflineNeedsInternetDialogActive({ notice }: { notice: OfflineNotice | null }) {
  // Se compara por identidad y no por contenido: cada evento crea un aviso nuevo,
  // asi que el mismo problema que vuelve a pasar se muestra otra vez, y el que el
  // cajero ya cerro no reaparece en cada render.
  const [cerrado, setCerrado] = useState<OfflineNotice | null>(null);
  const [montado, setMontado] = useState(false);

  useEffect(() => {
    setMontado(true);
  }, []);

  if (notice === null || cerrado === notice || !montado) return null;

  const guia = describeNotice(notice);
  const sinTurno = notice.kind === "no-session";

  // Portal al `body`: el aviso tiene que aparecer aunque el contenedor que lo monta
  // (la fila de chips del navbar) este oculto en pantallas angostas.
  return createPortal(
    <div
      className="fixed inset-0 z-[150] flex items-start justify-center bg-slate-900/30 p-4 backdrop-blur-[2px] sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="offline-aviso-titulo"
    >
      <div className="animate-in fade-in slide-in-from-top-2 w-full max-w-md rounded-3xl border border-slate-100 bg-white p-5 shadow-2xl">
        <div className="flex items-start gap-3">
          <span
            className={
              sinTurno
                ? "flex size-10 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-500"
                : "flex size-10 shrink-0 items-center justify-center rounded-2xl bg-amber-50 text-amber-600"
            }
          >
            {sinTurno ? <HiOutlineLockClosed size={20} aria-hidden="true" /> : <HiOutlineExclamationCircle size={20} aria-hidden="true" />}
          </span>

          <div className="min-w-0 flex-1">
            <h2 id="offline-aviso-titulo" className="text-sm font-black leading-tight text-slate-800">
              {guia.title}
            </h2>
            <p className="mt-1 text-xs font-medium leading-relaxed text-slate-500">{guia.body}</p>
          </div>

          <button
            type="button"
            onClick={() => setCerrado(notice)}
            aria-label="Cerrar aviso"
            className="-mr-1 -mt-1 rounded-xl p-1.5 text-slate-300 transition-colors hover:bg-slate-50 hover:text-slate-500"
          >
            <HiOutlineX size={16} />
          </button>
        </div>

        <div className="mt-4 rounded-2xl border border-slate-100 bg-slate-50/70 px-3 py-2.5">
          <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Qué hacer</p>
          <p className="mt-1 text-xs font-medium leading-relaxed text-slate-600">{guia.action}</p>
        </div>

        <button
          type="button"
          onClick={() => setCerrado(notice)}
          className="mt-4 w-full rounded-xl bg-slate-900 py-2.5 text-xs font-black text-white transition-colors hover:bg-slate-800"
        >
          Entendido
        </button>
      </div>
    </div>,
    document.body,
  );
}
