"use client";

import { useEffect, useState } from "react";
import { HiOutlineUserGroup, HiOutlineX } from "react-icons/hi";
import { cashierAccountantService } from "@/modules/cash-register/api/cashier-accountant.service";
import { useCashierWorkflowStore } from "@/modules/cash-register/store/cashier-workflow.store";
import type {
  CashierClosePhysicalCount,
  CashierTraspasoReceiver,
} from "@/modules/cash-register/types/cashier.types";

/**
 * Traspaso de la caja a otro cajero (S42).
 *
 * The cashier does not close the cash box: the cash session is closed only by
 * its Z report. Ending a shift means handing the box over to another cashier,
 * who starts at zero; the session stays alive until the Z. This dialog is the
 * only shift-ending action of the POS, so it takes both halves of the handover:
 * who receives (mandatory) and the physical count of the shift that leaves.
 */

const CONTEO_VACIO: CashierClosePhysicalCount = {
  efectivo_ves: 0,
  tarjeta_ves: 0,
  otros_ves: 0,
  pago_movil_ves: 0,
  biopago_ves: 0,
  cashea_ves: 0,
  efectivo_usd: 0,
  tarjeta_usd: 0,
  otros_usd: 0,
  divisa_electronica_usd: 0,
};

/**
 * Los campos se editan como texto (`TypedCount`) y se convierten al enviar: un
 * input numérico atado a un número no deja escribir "0,5" — el 0 inicial se
 * vuelve a renderizar y el cursor salta.
 */
type TypedCount = Record<keyof CashierClosePhysicalCount, string>;

const CONTEO_TEXTO_VACIO: TypedCount = {
  efectivo_ves: "",
  tarjeta_ves: "",
  otros_ves: "",
  pago_movil_ves: "",
  biopago_ves: "",
  cashea_ves: "",
  efectivo_usd: "",
  tarjeta_usd: "",
  otros_usd: "",
  divisa_electronica_usd: "",
};

const CAMPOS_VES: { field: keyof CashierClosePhysicalCount; label: string }[] = [
  { field: "efectivo_ves", label: "Efectivo" },
  { field: "tarjeta_ves", label: "Tarjeta" },
  { field: "pago_movil_ves", label: "Pago móvil" },
  { field: "biopago_ves", label: "Biopago" },
  { field: "cashea_ves", label: "Cashea" },
  { field: "otros_ves", label: "Otros" },
];

const CAMPOS_USD: { field: keyof CashierClosePhysicalCount; label: string }[] = [
  { field: "efectivo_usd", label: "Efectivo" },
  { field: "tarjeta_usd", label: "Tarjeta" },
  { field: "divisa_electronica_usd", label: "Divisa electrónica" },
  { field: "otros_usd", label: "Otros" },
];

/** An empty field is zero, never `NaN`: the backend rejects the whole body. */
function parseCountInput(raw: string): number {
  const parsed = Number(String(raw).replace(",", "."));
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

function toPhysicalCount(typed: TypedCount): CashierClosePhysicalCount {
  const conteo = { ...CONTEO_VACIO };
  for (const campo of Object.keys(CONTEO_VACIO) as (keyof CashierClosePhysicalCount)[]) {
    conteo[campo] = parseCountInput(typed[campo]);
  }
  return conteo;
}

interface TraspasoDialogProps {
  open: boolean;
  onClose: () => void;
}

export default function TraspasoDialog({ open, onClose }: TraspasoDialogProps) {
  const pharmacyId = useCashierWorkflowStore((s) => s.pharmacyId);
  const isSubmitting = useCashierWorkflowStore((s) => s.isSubmitting);
  const requestCloseSession = useCashierWorkflowStore((s) => s.requestCloseSession);

  const [cashiers, setCashiers] = useState<CashierTraspasoReceiver[]>([]);
  const [selected, setSelected] = useState("");
  const [conteo, setConteo] = useState<TypedCount>(CONTEO_TEXTO_VACIO);
  const [observaciones, setObservaciones] = useState("");
  const [loadingCashiers, setLoadingCashiers] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelected("");
    setConteo(CONTEO_TEXTO_VACIO);
    setObservaciones("");
    setError(null);
    if (!pharmacyId) return;

    let vigente = true;
    setLoadingCashiers(true);
    cashierAccountantService
      .fetchNextCashiers(pharmacyId)
      .then((resultado) => {
        if (vigente) setCashiers(resultado);
      })
      .catch(() => {
        if (vigente) setCashiers([]);
      })
      .finally(() => {
        if (vigente) setLoadingCashiers(false);
      });

    return () => {
      vigente = false;
    };
  }, [open, pharmacyId]);

  if (!open) return null;

  const elegido = cashiers.find((cajero) => cajero.id === selected);

  const handleConfirm = async () => {
    // Sin receptor no hay traspaso: el backend rechaza el cierre manual y acá
    // ni siquiera se manda el pedido.
    if (!selected) {
      setError("Elegí el cajero que recibe la caja.");
      return;
    }
    setError(null);
    await requestCloseSession(toPhysicalCount(conteo), {
      observations: observaciones.trim() || undefined,
      nextCashierId: selected,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="traspaso-titulo"
    >
      <div className="w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl p-6">
        <div className="flex items-start justify-between gap-4 mb-1">
          <h2
            id="traspaso-titulo"
            className="text-xl font-black text-slate-800 flex items-center gap-2"
          >
            <HiOutlineUserGroup className="text-[#0057FF] text-2xl" />
            Traspasar la caja
          </h2>
          <button
            onClick={onClose}
            aria-label="Cancelar el traspaso"
            className="text-slate-400 hover:text-slate-700 transition-colors"
          >
            <HiOutlineX className="text-2xl" />
          </button>
        </div>

        <p className="text-sm text-slate-500 mb-5">
          El cajero que recibe arranca <strong>en cero</strong>. Vos cerrás tu turno con
          el conteo de abajo y la sesión sigue abierta hasta el reporte Z.
        </p>

        <h3 className="text-xs font-black text-slate-400 uppercase tracking-wider mb-2">
          Quién recibe la caja
        </h3>

        {loadingCashiers ? (
          <p className="text-slate-500 text-sm py-4">Cargando cajeros…</p>
        ) : cashiers.length === 0 ? (
          <p className="text-sm text-amber-600 bg-amber-50 rounded-2xl p-4 mb-5">
            No hay otros cajeros en esta farmacia para recibir la caja.
          </p>
        ) : (
          <ul className="max-h-52 overflow-y-auto space-y-2 mb-5">
            {cashiers.map((cajero) => (
              <li key={cajero.id}>
                <button
                  type="button"
                  onClick={() => setSelected(cajero.id)}
                  aria-pressed={selected === cajero.id}
                  className={`w-full text-left px-4 py-3 rounded-2xl border font-semibold transition-all ${
                    selected === cajero.id
                      ? "border-[#0057FF] bg-blue-50 text-[#0057FF]"
                      : "border-slate-200 text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  {cajero.name || cajero.id}
                </button>
              </li>
            ))}
          </ul>
        )}

        <h3 className="text-xs font-black text-slate-400 uppercase tracking-wider mb-2">
          Tu conteo al entregar
        </h3>

        <div className="grid grid-cols-2 gap-3 mb-4">
          <div className="space-y-2">
            <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider">Bolívares</p>
            {CAMPOS_VES.map(({ field, label }) => (
              <label key={field} className="block">
                <span className="text-[11px] font-bold text-slate-500">{label}</span>
                <input
                  inputMode="decimal"
                  placeholder="0"
                  value={conteo[field]}
                  onChange={(event) =>
                    setConteo((prev) => ({
                      ...prev,
                      [field]: event.target.value,
                    }))
                  }
                  className="mt-0.5 w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </label>
            ))}
          </div>
          <div className="space-y-2">
            <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider">Dólares</p>
            {CAMPOS_USD.map(({ field, label }) => (
              <label key={field} className="block">
                <span className="text-[11px] font-bold text-slate-500">{label}</span>
                <input
                  inputMode="decimal"
                  placeholder="0"
                  value={conteo[field]}
                  onChange={(event) =>
                    setConteo((prev) => ({
                      ...prev,
                      [field]: event.target.value,
                    }))
                  }
                  className="mt-0.5 w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </label>
            ))}
          </div>
        </div>

        <label className="block mb-5">
          <span className="text-[11px] font-bold text-slate-500">Observaciones (opcional)</span>
          <textarea
            value={observaciones}
            onChange={(event) => setObservaciones(event.target.value)}
            rows={2}
            className="mt-0.5 w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm font-medium outline-none focus:ring-2 focus:ring-blue-500/20"
          />
        </label>

        {error && (
          <p className="text-xs font-bold text-red-600 bg-red-50 border border-red-100 rounded-2xl p-3 mb-4">
            {error}
          </p>
        )}

        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 bg-white border border-slate-200 text-slate-700 px-4 py-3 rounded-2xl font-bold hover:bg-slate-50 transition-all"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!selected || isSubmitting || cashiers.length === 0}
            className="flex-1 bg-[#0057FF] hover:bg-[#004cd4] text-white px-4 py-3 rounded-2xl font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting
              ? "Traspasando…"
              : elegido
                ? `Traspasar a ${elegido.name || elegido.id}`
                : "Traspasar"}
          </button>
        </div>
      </div>
    </div>
  );
}
