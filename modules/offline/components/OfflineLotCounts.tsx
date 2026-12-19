"use client";

// Conteo fisico de lotes negativos (S11, S25 / §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// La ruta local `/offline/count` existe en el sidecar; este componente es el
// llamador de produccion que usa el cajero para destrabar el cierre. Cada lote
// pendiente (producto + lote + orden) pide una confirmacion explicita antes de
// postear por `/api/offline`; al confirmar, refresca el snapshot local y el
// contador de negativos sin contar baja.
//
// S9/G1: en web no monta nada.

import { useState } from "react";

import { cn } from "@/modules/core/utils/ui";
import { CAPABILITIES } from "../lib/platform.ts";
import { COUNT_PATH } from "../lib/gate.ts";
import { emitOffline } from "../lib/offline-events.ts";
import type { OfflineUncountedLot } from "../lib/offline-status.ts";

export interface OfflineLotCountsProps {
  lots?: readonly OfflineUncountedLot[];
}

interface MensajeConteo {
  tipo: "ok" | "error";
  texto: string;
}

export default function OfflineLotCounts({ lots }: OfflineLotCountsProps) {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflineLotCountsActive lots={lots ?? []} />;
}

function claveDe(lot: OfflineUncountedLot): string {
  return `${lot.productId}\u0000${lot.lote}`;
}

async function contarLote(lot: OfflineUncountedLot): Promise<{ ok: boolean; message: string }> {
  try {
    const respuesta = await fetch("/api/offline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: COUNT_PATH,
        method: "POST",
        data: { productId: lot.productId, lote: lot.lote },
      }),
    });

    let cuerpo: unknown = null;

    try {
      cuerpo = await respuesta.json();
    } catch {
      cuerpo = null;
    }

    const registro =
      typeof cuerpo === "object" && cuerpo !== null
        ? (cuerpo as { success?: unknown; message?: unknown })
        : null;
    const mensaje =
      typeof registro?.message === "string" && registro.message.trim() !== ""
        ? registro.message
        : "No se pudo registrar el conteo del lote";

    if (respuesta.ok && registro?.success === true) {
      return {
        ok: true,
        message: `Lote ${lot.lote || "sin lote"} de ${lot.productId} marcado como contado.`,
      };
    }

    return { ok: false, message: mensaje };
  } catch {
    return { ok: false, message: "No se pudo contactar la terminal local" };
  }
}

function OfflineLotCountsActive({ lots }: { lots: readonly OfflineUncountedLot[] }) {
  const [confirmando, setConfirmando] = useState<string | null>(null);
  const [contando, setContando] = useState<string | null>(null);
  const [mensaje, setMensaje] = useState<MensajeConteo | null>(null);

  if (lots.length === 0) return null;

  const confirmar = async (lot: OfflineUncountedLot) => {
    const clave = claveDe(lot);
    setContando(clave);
    setMensaje(null);

    const resultado = await contarLote(lot);

    setContando(null);
    setMensaje({ tipo: resultado.ok ? "ok" : "error", texto: resultado.message });

    if (resultado.ok) {
      setConfirmando(null);
      emitOffline({ type: "tray-refresh" });
    }
  };

  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2.5">
      <p className="text-[10px] font-black uppercase tracking-wider text-amber-800">
        Lotes negativos pendientes de conteo físico
      </p>
      <ul className="mt-2 space-y-2">
        {lots.map((lot) => {
          const clave = claveDe(lot);
          const pidiendoConfirmacion = confirmando === clave;
          const ocupado = contando === clave;

          return (
            <li
              key={clave}
              className="rounded-xl border border-amber-200 bg-white/80 px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-[11px] font-bold text-amber-900" title={lot.productId}>
                    {lot.productId} · lote {lot.lote || "sin lote"}
                  </p>
                  {lot.orderId !== null && (
                    <p className="truncate font-mono text-[9px] font-bold text-amber-700" title={lot.orderId}>
                      Orden {lot.orderId}
                    </p>
                  )}
                </div>
                {!pidiendoConfirmacion && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmando(clave);
                      setMensaje(null);
                    }}
                    className="rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-amber-800 transition-colors hover:border-amber-400"
                  >
                    Contar lote
                  </button>
                )}
              </div>

              {pidiendoConfirmacion && (
                <div className="mt-2 space-y-2 border-t border-amber-100 pt-2">
                  <p className="text-[10px] font-medium leading-relaxed text-amber-900">
                    Confirma que contaste físicamente el lote {lot.lote || "sin lote"} de{" "}
                    {lot.productId} en el anaquel.
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={ocupado}
                      onClick={() => void confirmar(lot)}
                      className={cn(
                        "rounded-lg bg-amber-700 px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider text-white transition-colors",
                        ocupado ? "cursor-not-allowed opacity-60" : "hover:bg-amber-800",
                      )}
                    >
                      {ocupado ? "Guardando…" : "Confirmar conteo"}
                    </button>
                    <button
                      type="button"
                      disabled={ocupado}
                      onClick={() => setConfirmando(null)}
                      className="rounded-lg border border-amber-200 px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider text-amber-800 disabled:opacity-60"
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {mensaje !== null && (
        <p
          role={mensaje.tipo === "error" ? "alert" : "status"}
          className={cn(
            "mt-2 text-[10px] font-bold leading-relaxed",
            mensaje.tipo === "error" ? "text-rose-700" : "text-emerald-700",
          )}
        >
          {mensaje.texto}
        </p>
      )}
    </div>
  );
}
