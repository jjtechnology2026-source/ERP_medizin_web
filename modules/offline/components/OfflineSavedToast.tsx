"use client";

// Aviso "la orden se guardó local" (S2 / casos G1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El texto es el que pidio el negocio: la orden se guardo local y se sincroniza
// cuando vuelva el internet. Se apila (varias ventas offline seguidas), se va solo
// a los pocos segundos y NUNCA bloquea: el contenedor no captura el puntero, asi
// que el cajero puede seguir cobrando con el aviso en pantalla.
//
// S9/G1: en web no monta nada.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { HiOutlineCloudUpload } from "react-icons/hi";

import { CAPABILITIES } from "../lib/platform.ts";
import { subscribeOffline } from "../lib/offline-events.ts";

/** Lo que dura cada aviso. Suficiente para leerlo dos veces, corto para no molestar. */
const DURATION_MS = 6_000;

/** Tope de avisos apilados: mas de tres tapan la pantalla de cobro. */
const MAX_TOASTS = 3;

interface Aviso {
  id: number;
  orderId: string;
}

export default function OfflineSavedToast() {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflineSavedToastActive />;
}

function OfflineSavedToastActive() {
  const [avisos, setAvisos] = useState<Aviso[]>([]);
  const [montado, setMontado] = useState(false);

  useEffect(() => {
    let secuencia = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const desuscribir = subscribeOffline((event) => {
      if (event.type !== "order-saved-local") return;

      const id = (secuencia += 1);

      setAvisos((previos) => [
        ...previos.slice(-(MAX_TOASTS - 1)),
        { id, orderId: event.orderId },
      ]);

      const timer = setTimeout(() => {
        timers.delete(timer);
        setAvisos((previos) => previos.filter((aviso) => aviso.id !== id));
      }, DURATION_MS);

      timers.add(timer);
    });

    return () => {
      desuscribir();

      for (const timer of timers) {
        clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    setMontado(true);
  }, []);

  if (avisos.length === 0 || !montado) return null;

  // Portal al `body`: el aviso es un overlay y no puede quedar colgando del
  // navbar, que en pantallas angostas se oculta con `hidden`.
  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 top-16 z-[120] flex flex-col items-center gap-2 px-3">
      {avisos.map((aviso) => (
        <div
          key={aviso.id}
          role="status"
          aria-live="polite"
          className="animate-in fade-in slide-in-from-top-2 flex w-full max-w-md items-start gap-3 rounded-2xl border border-emerald-200 bg-white/95 px-4 py-3 text-left shadow-lg backdrop-blur-sm"
        >
          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">
            <HiOutlineCloudUpload size={16} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-black text-slate-800">
              La orden se guardó local. Se sincroniza cuando vuelva el internet.
            </p>
            <p className="mt-0.5 truncate font-mono text-[10px] font-bold text-slate-400">
              {aviso.orderId}
            </p>
          </div>
        </div>
      ))}
    </div>,
    document.body,
  );
}
