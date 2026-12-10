"use client";
import { HiPlus, HiX } from "react-icons/hi";
import { useCurrentOrderStore } from "@/modules/cash-register/store/current-order.store";

export default function OrderTabs() {
  const { orders, currentOrderIndex, switchOrder, newOrder, deleteOrderAt } = useCurrentOrderStore();

  // Una orden con productos no se borra de un clic: el cajero pudo haberla
  // armado con paciencia. Las vacias si, que es el caso normal.
  const requestDelete = (index: number) => {
    const order = orders[index];
    if (order && order.medications.length > 0) {
      const ok = window.confirm(
        `¿Eliminar la Orden ${index + 1} con ${order.medications.length} producto(s)?`,
      );
      if (!ok) return;
    }
    deleteOrderAt(index);
  };

  return (
    <div className="flex items-center gap-2 overflow-x-auto pb-1">
      {orders.map((order, i) => (
        <div key={i} className="relative shrink-0">
          <button
            type="button"
            onClick={() => switchOrder(i)}
            className={`px-4 py-2 max-lg:min-h-11 rounded-lg font-black text-[10px] tracking-wider uppercase transition-all whitespace-nowrap ${
              orders.length > 1 ? "pr-7" : ""
            } ${
              currentOrderIndex === i
                ? "bg-[#00d2ff] text-white shadow-xs"
                : "bg-slate-100 text-slate-500 hover:bg-slate-200"
            }`}
          >
            Orden {i + 1}
            <span className="ml-1.5 text-[9px] opacity-80">({order.medications.length})</span>
          </button>
          {orders.length > 1 && (
            <button
              type="button"
              onClick={() => requestDelete(i)}
              title={`Eliminar Orden ${i + 1}`}
              aria-label={`Eliminar Orden ${i + 1}`}
              className={`absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded transition-all opacity-60 hover:opacity-100 hover:text-red-600 ${
                currentOrderIndex === i ? "text-white" : "text-slate-400"
              }`}
            >
              <HiX size={11} />
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        onClick={newOrder}
        className="flex items-center justify-center w-6 h-6 max-lg:w-11 max-lg:h-11 rounded-full bg-[#0057FF] text-white hover:bg-blue-700 hover:scale-105 active:scale-95 transition-all shadow-xs shrink-0"
        title="Nueva Orden"
        aria-label="Nueva orden"
      >
        <HiPlus size={13} />
      </button>
    </div>
  );
}
