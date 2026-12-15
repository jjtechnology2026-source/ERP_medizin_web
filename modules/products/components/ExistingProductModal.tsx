"use client";

import { HiOutlineExclamationCircle } from "react-icons/hi";
import ModalWrapper from "@/components/shared/modals/ModalWrapper";
import type { ProductCollision } from "../lib/product-collision";

interface ExistingProductModalProps {
  collision: ProductCollision | null;
  isOpening?: boolean;
  onClose: () => void;
  onOpenExisting: () => void;
}

/**
 * Modal de "producto ya existe" (S4): el alta de un producto chocó con un EAN
 * que ya pertenece al catálogo. Muestra el código y el nombre del producto
 * existente y ofrece abrirlo (editar si ya está en inventario, o asociarlo a la
 * farmacia) en vez de crear un duplicado.
 */
export default function ExistingProductModal({
  collision,
  isOpening = false,
  onClose,
  onOpenExisting,
}: ExistingProductModalProps) {
  return (
    <ModalWrapper isOpen={!!collision} onClose={onClose} zIndex={1100}>
      <div className="w-full max-w-md rounded-[2.5rem] bg-white p-6 shadow-2xl sm:p-8">
        <div className="flex flex-col items-center text-center">
          <div className="mb-4 rounded-full bg-amber-100 p-4 text-amber-600">
            <HiOutlineExclamationCircle size={40} />
          </div>
          <h2 className="text-2xl font-black text-slate-800">Producto ya existe</h2>
          <p className="mt-2 text-sm font-bold text-slate-500">
            El código de barras ya pertenece a otro producto del catálogo. No se creó un duplicado.
          </p>
        </div>

        {collision && (
          <dl className="mt-6 space-y-3 rounded-3xl border border-slate-100 bg-slate-50 p-4">
            <div>
              <dt className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                Código de barras
              </dt>
              <dd className="mt-1 break-all font-mono text-sm font-bold text-blue-600">
                {collision.barCode}
              </dd>
            </div>
            <div>
              <dt className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                Producto existente
              </dt>
              <dd className="mt-1 break-words text-sm font-black text-slate-800">
                {collision.productName}
              </dd>
            </div>
          </dl>
        )}

        <div className="mt-6 flex flex-col gap-3 sm:flex-row">
          <button
            type="button"
            onClick={onClose}
            disabled={isOpening}
            className="min-h-12 flex-1 rounded-2xl bg-slate-100 px-4 text-sm font-black text-slate-500 transition-colors hover:bg-slate-200 disabled:opacity-50"
          >
            Cerrar
          </button>
          <button
            type="button"
            onClick={onOpenExisting}
            disabled={isOpening || !collision}
            className="min-h-12 flex-[1.5] rounded-2xl bg-blue-600 px-4 text-sm font-black text-white shadow-lg shadow-blue-100 transition-all active:scale-[0.98] disabled:opacity-50"
          >
            {isOpening ? "Buscando..." : "Abrir producto existente"}
          </button>
        </div>
      </div>
    </ModalWrapper>
  );
}
