"use client";

import { Component, type ReactNode } from "react";

/**
 * Los diálogos de la caja se descargan recién cuando el cajero los abre
 * (`next/dynamic`). Mientras baja el chunk se muestra el mismo velo del diálogo:
 * la caja no queda clickeable a ciegas y el toque del cajero tiene respuesta,
 * sin inventar un spinner que después no dice nada.
 */
export function DialogLoading({ label = "Cargando…" }: { label?: string }) {
  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 backdrop-blur-md px-4"
      role="status"
      aria-live="polite"
    >
      <div className="rounded-2xl bg-white px-5 py-3 text-xs font-black text-slate-600 shadow-xl">
        {label}
      </div>
    </div>
  );
}

type Props = { label: string; onDismiss: () => void; children: ReactNode };
type State = { failed: boolean };

/**
 * Si el chunk del diálogo no baja (sin red, deploy nuevo en medio de la venta),
 * React rechaza el import y sin frontera se caería la caja entera. Acá se
 * reemplaza sólo el diálogo por un aviso.
 *
 * La venta no puede completarse sola: `onComplete` lo llama el propio
 * `PaymentDialog` después de su confirmación, así que sin él no hay venta
 * registrada. El carrito vive en memoria (no se persiste), por eso se avisa
 * antes de recargar.
 */
export default class DialogChunkBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 backdrop-blur-md px-4">
        <div className="w-full max-w-sm rounded-3xl bg-white p-6 text-center shadow-xl">
          <p className="text-sm font-black text-slate-800">
            No se pudo cargar {this.props.label}
          </p>
          <p className="mt-2 text-xs font-bold leading-snug text-slate-500">
            No se registró ninguna venta. Revisá la conexión y volvé a intentarlo.
          </p>
          <button
            type="button"
            onClick={this.props.onDismiss}
            className="mt-4 w-full rounded-2xl bg-[#0057FF] px-4 py-3 text-sm font-black text-white transition-colors active:bg-[#0046CC]"
          >
            Volver a la caja
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-2 w-full rounded-2xl bg-slate-100 px-4 py-3 text-xs font-black text-slate-500 transition-colors active:bg-slate-200"
          >
            Recargar la pantalla (se pierde el carrito)
          </button>
        </div>
      </div>
    );
  }
}
