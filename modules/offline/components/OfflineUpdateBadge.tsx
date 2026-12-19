"use client";

// Superficie chica del estado de actualizacion del ejecutable (S28 / casos F1 y
// F5 de `odd/tasks/pos-offline-desktop.md`).
//
// Muestra uno de los cuatro estados y, cuando la terminal no tiene turno abierto
// ni pendientes, ofrece instalar. El estado lo decide el shell de Tauri
// (`update_check` / `update_gate`) y la maquina de estados pura de
// `lib/update-state.ts`: este componente solo lo pinta.
//
// S9/G1: en web no monta NADA (el corte lo hace el envoltorio con
// `CAPABILITIES.offline`). Que existan los globals de Tauri no habilita nada.
//
// DONDE SE MONTA: dentro de `OfflineStatusBadge`, que ya vive en el navbar.

import { useCallback, useEffect, useState } from "react";

import { cn } from "@/modules/core/utils/ui";
import { CAPABILITIES } from "../lib/platform.ts";
import { checkForUpdate, installUpdate, resolveTauriInvoke } from "../lib/updater.ts";
import { describeUpdateState, type UpdateOutcome } from "../lib/update-state.ts";

const TONE: Record<string, string> = {
  sky: "bg-sky-50 text-sky-700 border-sky-200",
  emerald: "bg-emerald-50 text-emerald-700 border-emerald-200",
  amber: "bg-amber-50 text-amber-700 border-amber-200",
};

const DOT: Record<string, string> = {
  sky: "bg-sky-500",
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
};

export default function OfflineUpdateBadge() {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflineUpdateBadgeActive />;
}

function OfflineUpdateBadgeActive() {
  const [outcome, setOutcome] = useState<UpdateOutcome | null>(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const revisar = useCallback(async () => {
    const invoke = resolveTauriInvoke();

    if (invoke === null) return;

    const resultado = await checkForUpdate(invoke);

    if (resultado !== null) {
      setOutcome(resultado);
    }
  }, []);

  useEffect(() => {
    void revisar();
  }, [revisar]);

  if (outcome === null) return null;

  const vista = describeUpdateState(outcome.state);

  const instalar = async () => {
    const invoke = resolveTauriInvoke();

    if (invoke === null) return;

    setWorking(true);
    setMessage(null);

    try {
      const resultado = await installUpdate(invoke);

      if (resultado !== null) {
        setMessage(resultado.message);

        if (!resultado.ok) {
          setOutcome(resultado.outcome);
        }
      }
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => void revisar()}
        disabled={working}
        title={outcome.message}
        role="status"
        aria-live="polite"
        className={cn(
          "flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider select-none",
          TONE[vista.tone],
        )}
      >
        <span className={cn("size-1.5 rounded-full", DOT[vista.tone])} aria-hidden="true" />
        {vista.label}
      </button>

      {/* F1: solo con el turno cerrado y la cola vacia se puede instalar. */}
      {outcome.canInstall && (
        <button
          type="button"
          onClick={() => void instalar()}
          disabled={working}
          className="rounded-xl border border-sky-200 bg-sky-50 px-2 py-1.5 text-[10px] font-black uppercase tracking-wider text-sky-700 disabled:opacity-60"
        >
          {working ? "Instalando…" : "Instalar"}
        </button>
      )}

      {message !== null && (
        <span className="max-w-[220px] truncate text-[10px] font-medium text-slate-600" title={message}>
          {message}
        </span>
      )}
    </div>
  );
}
