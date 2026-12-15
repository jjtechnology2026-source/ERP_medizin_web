"use client";
import { useEffect, useState } from "react";
import { casheaBsFromUsd, casheaUsdFromBs } from "@/modules/cash-register/lib/cashea-amounts";

interface CasheaAmountFieldProps {
  /** Monto en Bs tal como esta guardado en la orden. */
  amountBs: number;
  /** Tasa Bs/USD vigente. */
  rate: number;
  /** Monto en Bs que falta cobrar para cerrar el pendiente (boton Total). */
  fillAmountBs: number;
  /** Recibe el monto en Bs: es la unidad que guarda la orden y envia el backend. */
  onChange: (amountBs: number) => void;
}

const toInput = (usd: number) => (usd > 0 ? usd.toFixed(2) : "");

/**
 * Campo de cobro Cashea. El cajero escribe en divisas ($) y ve el equivalente en
 * Bs, porque Cashea se cobra y viaja a administracion en divisa. El monto que se
 * guarda sigue siendo Bs: cambiar la unidad persistida seria cambiar el contrato
 * con el backend, y esto es solo presentacion.
 *
 * El borrador es texto, no un valor derivado del Bs guardado: si se derivara,
 * tipear "52." recalcularia a 52 y se comeria el punto, y el cajero terminaria
 * escribiendo "525".
 */
export function CasheaAmountField({ amountBs, rate, fillAmountBs, onChange }: CasheaAmountFieldProps) {
  const [draft, setDraft] = useState(() => toInput(casheaUsdFromBs(amountBs, rate)));

  // Resincroniza cuando el monto cambia por fuera del input: boton Total o
  // cambio de tasa. Si el cambio vino del propio input el borrador ya coincide
  // y no se pisa lo que esta escribiendo el cajero.
  useEffect(() => {
    const draftBs = casheaBsFromUsd(parseFloat(draft) || 0, rate);
    if (Math.abs(draftBs - amountBs) > 0.005) {
      // Reset de estado frente a un valor externo; el guard de arriba evita el
      // bucle porque solo entra cuando el Bs guardado dejo de coincidir con el
      // campo. Sin esto el cajero podria ver un USD distinto del Bs que viaja.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reseteo ante valor externo, no estado derivable
      setDraft(toInput(casheaUsdFromBs(amountBs, rate)));
    }
  }, [amountBs, rate, draft]);

  const usd = parseFloat(draft) || 0;
  const canFill = fillAmountBs > 0;

  return (
    <div>
      <label className="text-[10px] font-bold text-slate-600 mb-1 block">Monto en $</label>
      <div className="flex gap-2">
        <input
          type="number"
          step="0.01"
          value={draft}
          onChange={(e) => {
            const next = e.target.value;
            setDraft(next);
            onChange(casheaBsFromUsd(parseFloat(next) || 0, rate));
          }}
          placeholder="0.00"
          className="flex-1 min-w-0 px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm max-lg:text-base font-bold text-slate-900 placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-blue-500/20"
        />
        {canFill && (
          <button
            type="button"
            onClick={() => {
              // Se fija el Bs exacto del pendiente, no el que resulta de redondear
              // las divisas: si no, "Pendiente" quedaria en unos bolivares de diferencia.
              setDraft(toInput(casheaUsdFromBs(fillAmountBs, rate)));
              onChange(fillAmountBs);
            }}
            className="px-3 py-3 bg-emerald-500 text-white rounded-xl text-xs font-black hover:bg-emerald-600 transition-all whitespace-nowrap flex-shrink-0"
            title="Pago completo"
          >
            Total
          </button>
        )}
      </div>
      {usd > 0 && (
        <span className="text-[10px] text-slate-400 font-medium mt-1 block">
          ≈ Bs {casheaBsFromUsd(usd, rate).toFixed(2)}
        </span>
      )}
    </div>
  );
}
