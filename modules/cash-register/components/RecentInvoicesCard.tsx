"use client";
import { useState } from "react";
import dynamic from "next/dynamic";
import { useCashierWorkflowStore } from "@/modules/cash-register/store/cashier-workflow.store";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import DialogChunkBoundary, {
  DialogLoading,
} from "@/modules/cash-register/components/DialogChunkBoundary";
import RecordCard from "@/components/ui/record-card";
import type { CashierInvoice } from "@/modules/cash-register/types/cashier.types";

// La tarjeta se ve desde el primer render, pero el detalle sólo se abre cuando
// el cajero toca una factura de la lista: se descarga en ese momento.
const InvoiceDetailDialog = dynamic(
  () => import("@/modules/cash-register/components/InvoiceDetailDialog"),
  { ssr: false, loading: () => <DialogLoading label="Cargando la factura…" /> },
);

/**
 * The page numbers a phone pager shows: first, last and the pages around the
 * current one, with a gap marker where pages are skipped. Rendering one 44px
 * target per page overflows the ~310px card once a shift has more than a few
 * documents, so the window is capped at five numbers plus two gaps.
 */
function phonePageItems(current: number, total: number): (number | "gap")[] {
  if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1);

  const items: (number | "gap")[] = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);

  if (start > 2) items.push("gap");
  for (let page = start; page <= end; page++) items.push(page);
  if (end < total - 1) items.push("gap");
  items.push(total);

  return items;
}

export default function RecentInvoicesCard() {
  const { sessionInvoices, activeSession } = useCashierWorkflowStore();
  const [selectedInvoice, setSelectedInvoice] = useState<CashierInvoice | null>(null);

  const profile = useAuthStore((s) => s.profile);
  const currentUser = profile?.name || "Sistema";

  const [currentPage, setCurrentPage] = useState(1);

  const itemsPerPage = 5;

  if (!activeSession) {
    return (
      <div className="bg-white rounded-3xl shadow-sm border border-slate-100 p-6">
        <h3 className="text-sm font-black text-slate-400 uppercase tracking-wider mb-4">
          Documentos del turno
        </h3>
        <p className="text-xs font-bold text-slate-300 text-center py-8">
          No hay sesión activa para listar facturas
        </p>
      </div>
    );
  }

  // Ordenar documentos de más reciente a más viejo
  const sortedInvoices = [...sessionInvoices].sort((a, b) => {
    const dateA = a.emittedAt ? new Date(a.emittedAt).getTime() : 0;
    const dateB = b.emittedAt ? new Date(b.emittedAt).getTime() : 0;
    return dateB - dateA;
  });

  const totalSold = sessionInvoices.reduce((sum, inv) => sum + inv.totalVes, 0);

  // Lógica de paginación
  const totalPages = Math.ceil(sortedInvoices.length / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentInvoices = sortedInvoices.slice(startIndex, startIndex + itemsPerPage);

  const formatDate = (dateString?: string | null) => {
    if (!dateString) return "-";
    try {
      const d = new Date(dateString);
      if (isNaN(d.getTime())) return dateString;
      return d.toLocaleString("es-VE", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    } catch {
      return dateString;
    }
  };

  return (
    <div className="bg-white rounded-3xl shadow-sm border border-slate-100 p-5 flex flex-col gap-4">
      {/* Encabezado del Listado */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <h3 className="text-base font-black text-slate-800 flex items-center gap-2">
          <span className="w-1.5 h-4 bg-[#0057FF] rounded-full inline-block"></span>
          Documentos del turno
        </h3>
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider">Total facturado:</span>
          <span className="text-xs font-black text-[#0057FF] font-mono bg-blue-50/50 border border-blue-100/50 px-3 py-1 rounded-xl">
            Bs {totalSold.toFixed(2)}
          </span>
        </div>
      </div>

      {sortedInvoices.length === 0 ? (
        <p className="text-xs font-bold text-slate-300 text-center py-10">
          Sin facturas emitidas en esta sesión activa.
        </p>
      ) : (
        <>
        {/* Phone: one card per document with number, total, state and a visible
            row action (specs S5, S7). The eight-column table goes `min-w-[900px]`
            wide, so it only renders from `lg` up and keeps its desktop look. */}
        <ul className="flex flex-col gap-2 lg:hidden">
          {currentInvoices.map((inv) => (
            <RecordCard
              key={inv.id}
              title={<span className="font-mono">{inv.controlNumber}</span>}
              subtitle={formatDate(inv.emittedAt)}
              fields={[
                { label: "Total Bs", value: `Bs ${inv.totalVes.toFixed(2)}`, emphasis: "strong" },
                {
                  label: "Total USD",
                  value: `$ ${(inv.totalVes / (inv.exchangeRate || 1)).toFixed(2)}`,
                },
                { label: "Estado", value: "Emitida" },
              ]}
              actions={
                <button
                  type="button"
                  onClick={() => setSelectedInvoice(inv)}
                  className="flex items-center justify-center rounded-xl bg-blue-50 px-3 text-[11px] font-black uppercase tracking-wide text-[#0057FF] transition-colors active:bg-blue-100"
                >
                  Ver
                </button>
              }
            >
              <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                <div className="min-w-0">
                  <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">Cliente</dt>
                  <dd className="truncate font-bold text-slate-600">{inv.clientName || "—"}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">Usuario</dt>
                  <dd className="truncate font-bold text-slate-600">{currentUser}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">Tipo</dt>
                  <dd className="font-bold text-slate-600">Factura</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">Tasa</dt>
                  <dd className="font-bold text-slate-600 font-mono">
                    {(inv.exchangeRate || 0).toFixed(2)}
                  </dd>
                </div>
              </dl>
            </RecordCard>
          ))}
        </ul>

        <div className="hidden lg:block overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[900px]">
            <thead>
              <tr className="border-b border-slate-100 pb-2">
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3 pl-1">No. Control</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3">Fecha y Hora</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3">Tipo</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3">Doc. Asociado</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3">Cliente</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3">Usuario</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3 text-right">Monto Bs</th>
                <th className="text-[9px] font-black text-slate-400 uppercase tracking-wider pb-3 text-right">Monto USD</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {currentInvoices.map((inv) => (
                <tr key={inv.id} onClick={() => setSelectedInvoice(inv)} className="hover:bg-slate-50/40 transition-colors cursor-pointer">
                  <td className="py-3 pl-1">
                    <span className="text-xs font-black text-slate-700 font-mono tracking-tight">
                      {inv.controlNumber}
                    </span>
                  </td>
                  <td className="py-3">
                    <span className="text-[11px] font-bold text-slate-500 font-mono">
                      {formatDate(inv.emittedAt)}
                    </span>
                  </td>
                  <td className="py-3">
                    <span className="text-xs font-bold text-slate-700">Factura</span>
                  </td>
                  <td className="py-3">
                    <span className="text-xs font-bold text-slate-500">-</span>
                  </td>
                  <td className="py-3">
                    <span className="text-xs font-bold text-slate-700 block max-w-[150px] truncate" title={inv.clientName}>
                      {inv.clientName}
                    </span>
                  </td>
                  <td className="py-3">
                    <span className="text-xs font-bold text-slate-700">{currentUser}</span>
                  </td>
                  <td className="py-3 text-right">
                    <span className="text-xs font-black text-slate-800 font-mono">
                      Bs {inv.totalVes.toFixed(2)}
                    </span>
                  </td>
                  <td className="py-3 text-right">
                    <span className="text-[11px] font-bold text-slate-500 font-mono">
                      $ {(inv.totalVes / (inv.exchangeRate || 1)).toFixed(2)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}

      {selectedInvoice && (
        <DialogChunkBoundary
          label="el detalle de la factura"
          onDismiss={() => setSelectedInvoice(null)}
        >
          <InvoiceDetailDialog invoice={selectedInvoice} onClose={() => setSelectedInvoice(null)} />
        </DialogChunkBoundary>
      )}

      {/* Controles de Paginación */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between border-t border-slate-100 pt-4 mt-2 flex-wrap gap-4">
          <span className="text-[10px] font-bold text-slate-400">
            Mostrando {startIndex + 1} a {Math.min(startIndex + itemsPerPage, sortedInvoices.length)} de {sortedInvoices.length} documentos
          </span>
          {/* Phone pager: a wrapped row of 44×44 targets over a bounded window of
              pages (specs S3, S6). One target per page used to overflow the card
              silently, because the shell clips horizontal overflow. */}
          <div className="flex flex-wrap items-center gap-1.5 lg:hidden">
            <button
              onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
              disabled={currentPage === 1}
              className="min-h-11 px-3 text-[9px] font-black bg-slate-50 hover:bg-slate-100 text-slate-600 border border-slate-200/60 rounded-lg transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Anterior
            </button>
            {phonePageItems(currentPage, totalPages).map((item, i) =>
              item === "gap" ? (
                <span
                  key={`gap-${i}`}
                  aria-hidden="true"
                  className="flex min-h-11 min-w-6 items-center justify-center px-1 text-[9px] font-black text-slate-400"
                >
                  …
                </span>
              ) : (
                <button
                  key={item}
                  onClick={() => setCurrentPage(item)}
                  aria-label={`Página ${item}`}
                  aria-current={currentPage === item ? "page" : undefined}
                  className={`min-h-11 min-w-11 flex items-center justify-center text-[9px] font-black rounded-lg transition-all border cursor-pointer ${
                    currentPage === item
                      ? "bg-[#0057FF] text-white border-[#0057FF] shadow-xs"
                      : "bg-white text-slate-600 border-slate-200/60 hover:bg-slate-50"
                  }`}
                >
                  {item}
                </button>
              ),
            )}
            <button
              onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
              disabled={currentPage === totalPages}
              className="min-h-11 px-3 text-[9px] font-black bg-slate-50 hover:bg-slate-100 text-slate-600 border border-slate-200/60 rounded-lg transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Siguiente
            </button>
          </div>

          {/* Desktop pager: unchanged, one target per page (spec S4). */}
          <div className="hidden items-center gap-1.5 lg:flex">
            <button
              onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
              disabled={currentPage === 1}
              className="px-2.5 py-1.5 text-[9px] font-black bg-slate-50 hover:bg-slate-100 text-slate-600 border border-slate-200/60 rounded-lg transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Anterior
            </button>
            {Array.from({ length: totalPages }).map((_, i) => (
              <button
                key={i}
                onClick={() => setCurrentPage(i + 1)}
                className={`w-6 h-6 flex items-center justify-center text-[9px] font-black rounded-lg transition-all border cursor-pointer ${
                  currentPage === i + 1
                    ? "bg-[#0057FF] text-white border-[#0057FF] shadow-xs"
                    : "bg-white text-slate-600 border-slate-200/60 hover:bg-slate-50"
                }`}
              >
                {i + 1}
              </button>
            ))}
            <button
              onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
              disabled={currentPage === totalPages}
              className="px-2.5 py-1.5 text-[9px] font-black bg-slate-50 hover:bg-slate-100 text-slate-600 border border-slate-200/60 rounded-lg transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Siguiente
            </button>
          </div>
        </div>
      )}


    </div>
  );
}