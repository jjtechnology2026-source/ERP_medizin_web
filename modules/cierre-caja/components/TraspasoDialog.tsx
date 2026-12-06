"use client";

import { HiOutlineUserGroup, HiOutlineX } from "react-icons/hi";

export type CajeroTraspaso = { id: string; name: string };

/**
 * Traspaso de la caja a otro cajero (S38).
 *
 * El traspaso **no** cierra la sesión: corta el turno del que entrega y deja el
 * turno activo en el que recibe, que arranca en cero (S35, S37). Después del
 * traspaso, el que entregó ya no puede facturar en esta caja y el que recibió sí
 * (S36). Por eso el diálogo nombra el efecto en vez de preguntar "¿confirmás?":
 * el cajero tiene que saber a quién le está dejando la caja.
 */
export default function TraspasoDialog({
  open,
  cashiers,
  selected,
  loading,
  onSelect,
  onCancel,
  onConfirm,
  observaciones,
  onObservaciones,
}: {
  open: boolean;
  cashiers: CajeroTraspaso[];
  selected: string;
  loading: boolean;
  onSelect: (id: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  /**
   * Explicación del arqueo, cuando el conteo no alcanza.
   *
   * El backend rechaza un arqueo en cero con efectivo esperado si no hay una
   * explicación de verdad (T8): sin este campo, un cajero que entrega el cajón
   * vacío por una razón legítima se quedaba sin forma de traspasar.
   */
  observaciones: string;
  onObservaciones: (valor: string) => void;
}) {
  if (!open) return null;

  const elegido = cashiers.find((c) => c.id === selected);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="traspaso-titulo"
    >
      <div className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl p-6">
        <div className="flex items-start justify-between gap-4 mb-1">
          <h2 id="traspaso-titulo" className="text-xl font-black text-slate-800 flex items-center gap-2">
            <HiOutlineUserGroup className="text-[#0057FF] text-2xl" />
            Traspasar la caja
          </h2>
          <button
            onClick={onCancel}
            aria-label="Cancelar el traspaso"
            className="text-slate-400 hover:text-slate-700 transition-colors"
          >
            <HiOutlineX className="text-2xl" />
          </button>
        </div>

        <p className="text-sm text-slate-500 mb-5">
          El cajero que recibe arranca <strong>en cero</strong>. Vos cerrás tu turno con
          el conteo que cargaste y no podés volver a facturar en esta caja.
        </p>

        {loading ? (
          <p className="text-slate-500 text-sm py-6">Cargando cajeros…</p>
        ) : cashiers.length === 0 ? (
          <p className="text-sm text-amber-600 bg-amber-50 rounded-2xl p-4">
            No hay otros cajeros en esta farmacia para recibir la caja.
          </p>
        ) : (
          <ul className="max-h-64 overflow-y-auto space-y-2 mb-5">
            {cashiers.map((cajero) => (
              <li key={cajero.id}>
                <button
                  onClick={() => onSelect(cajero.id)}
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

        <label className="block mb-3">
          <span className="text-xs font-bold text-slate-600">
            Explicación del arqueo (si el conteo no alcanza)
          </span>
          <input
            type="text"
            value={observaciones}
            onChange={(e) => onObservaciones(e.target.value)}
            placeholder="Ej.: se depositó el efectivo en el banco a las 4"
            className="mt-1 w-full px-4 py-3 border border-slate-300 rounded-xl text-sm font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500/20"
          />
        </label>

        <div className="flex gap-3">
          <button
            onClick={onCancel}
            className="flex-1 bg-white border border-slate-200 text-slate-700 px-4 py-3 rounded-2xl font-bold hover:bg-slate-50 transition-all"
          >
            Cancelar
          </button>
          <button
            onClick={onConfirm}
            disabled={!selected}
            className="flex-1 bg-[#0057FF] hover:bg-[#004cd4] text-white px-4 py-3 rounded-2xl font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {elegido ? `Traspasar a ${elegido.name || elegido.id}` : "Traspasar"}
          </button>
        </div>
      </div>
    </div>
  );
}
