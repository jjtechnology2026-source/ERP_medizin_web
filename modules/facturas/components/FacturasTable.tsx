"use client";
import { useState, useEffect, useMemo } from "react";
import {
  HiOutlineEye,
  HiOutlineDocumentText,
  HiOutlineRefresh,
  HiOutlineSearch,
} from "react-icons/hi";
import type {
  FacturaListItem,
  NotaCreditoResumen,
  FacturaFilters,
  FacturaEstadoFilter,
} from "../types";
import { facturasService } from "../api/facturas.service";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import dynamic from "next/dynamic";

// Los dos dialogos se renderizan SOLO cuando el cajero elige una factura
// (`selectedFactura` / `selectedDetailFactura`), pero se importaban siempre:
// la nota de credito son 763 lineas con su logica fiscal. Con `ssr:false`
// el chunk se descarga al abrir, no al entrar a la lista.
const FacturaDetailDialog = dynamic(() => import("./FacturaDetailDialog"), { ssr: false });
const FacturaNotaCreditoDialog = dynamic(() => import("./FacturaNotaCreditoDialog"), { ssr: false });
import FacturasCardList from "./FacturasCardList";

interface FacturasTableProps {
  facturas: FacturaListItem[];
  isLoading: boolean;
  onRefresh: () => void;
  filtros: FacturaFilters;
  /** Document state chosen in the phone filter sheet (spec S6). */
  estado: FacturaEstadoFilter;
}

function SkeletonRow() {
  return (
    <tr className="animate-pulse">
      {Array.from({ length: 7 }).map((_, i) => (
        <td key={i} className="px-6 py-3">
          <div className={`h-4 bg-[#F1F3F5] rounded-lg ${i === 0 ? "w-24" : i === 2 ? "w-32" : i === 3 ? "w-20" : i === 4 ? "w-16 ml-auto" : i === 5 ? "w-14 ml-auto" : i === 6 ? "w-16 mx-auto" : "w-28"}`} />
        </td>
      ))}
    </tr>
  );
}

export default function FacturasTable({ facturas, isLoading, onRefresh, filtros, estado }: FacturasTableProps) {
  const profile = useAuthStore((s) => s.profile);
  const usesDigitalBilling = profile?.usesDigitalBilling ?? false;
  const [selectedFactura, setSelectedFactura] = useState<FacturaListItem | null>(null);
  const [selectedDetailFactura, setSelectedDetailFactura] = useState<FacturaListItem | null>(null);
  const [ncPorFactura, setNcPorFactura] = useState<Record<string, NotaCreditoResumen[]>>({});
  const [page, setPage] = useState(1);

  const loadNcPorFactura = () => {
    if (!filtros.pharmacy_id) return;
    facturasService.listNotasCredito({
      pharmacy_id: filtros.pharmacy_id,
      fecha_desde: filtros.fecha_desde,
      fecha_hasta: filtros.fecha_hasta,
    }).then((list) => {
      const map: Record<string, NotaCreditoResumen[]> = {};
      for (const nc of list) {
        if (!map[nc.factura_id]) map[nc.factura_id] = [];
        map[nc.factura_id].push(nc);
      }
      setNcPorFactura(map);
    }).catch(() => {});
  };

  useEffect(() => {
    loadNcPorFactura();
  }, [filtros.pharmacy_id, filtros.fecha_desde, filtros.fecha_hasta]);

  const handleRefresh = () => {
    loadNcPorFactura();
    onRefresh();
  };

  const hasNotaCredito = (id: string) => (ncPorFactura[id]?.length ?? 0) > 0;

  // The state filter is a view over the list the service already returned: it
  // never changes the request, so it cannot alter what desktop asks for (S4).
  const visibleFacturas = useMemo(() => {
    if (estado === "all") return facturas;
    return facturas.filter((f) =>
      estado === "con-nc" ? hasNotaCredito(f.id) : !hasNotaCredito(f.id),
    );
  }, [facturas, estado, ncPorFactura]);

  // A narrower list must not leave the pager past the first page.
  useEffect(() => {
    setPage(1);
  }, [estado]);

  const perPage = 20;

  const totalPages = Math.ceil(visibleFacturas.length / perPage);
  const start = (page - 1) * perPage;
  const pageItems = visibleFacturas.slice(start, start + perPage);

  const formatDate = (d: string) => {
    if (!d) return "—";
    try {
      return new Date(d).toLocaleString("es-VE", {
        day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit", hour12: false,
      });
    } catch {
      return d;
    }
  };

  return (
    <>
    {/* Desktop: the seven-column table, its toolbar and the numbered pager stay
        exactly as they were (S4). */}
    <div className="hidden lg:block bg-white rounded-2xl border border-[#E4E7EB] shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E4E7EB]">
        <div className="flex items-center gap-2.5">
          <span className="text-sm font-bold text-[#0F172A]">Facturas</span>
          {!isLoading && (
            <span className="text-[11px] font-bold text-slate-400 bg-[#F8FAFC] px-2 py-0.5 rounded-md border border-[#E4E7EB]">
              {visibleFacturas.length}
            </span>
          )}
        </div>
        <button
          onClick={handleRefresh}
          disabled={isLoading}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-[#F8FAFC] hover:bg-[#F1F3F5] text-slate-600 rounded-lg text-[11px] font-bold transition-all duration-200 border border-[#E4E7EB] disabled:opacity-50"
        >
          <HiOutlineRefresh size={13} className={isLoading ? "animate-spin" : ""} />
          Actualizar
        </button>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse min-w-[900px]">
          <thead>
            <tr className="border-b border-[#F1F3F5]">
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3">Nro. Control</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3">Fecha</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3">Cliente</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3">RIF</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3 text-right">Total VES</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3 text-right">Total USD</th>
              <th className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-5 py-3 text-center w-28">Acciones</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F8FAFC]">
            {isLoading ? (
              Array.from({ length: 6 }).map((_, i) => <SkeletonRow key={i} />)
            ) : visibleFacturas.length === 0 ? (
              <tr>
                <td colSpan={7}>
                  <div className="flex flex-col items-center justify-center py-16 px-4">
                    <div className="w-14 h-14 rounded-2xl bg-[#F8FAFC] border border-[#E4E7EB] flex items-center justify-center mb-4">
                      <HiOutlineSearch size={24} className="text-slate-300" />
                    </div>
                    <p className="text-sm font-bold text-[#0F172A] mb-1">No hay facturas en este período</p>
                    <p className="text-xs text-slate-400 text-center max-w-xs">
                      Probá ajustando las fechas de búsqueda o verificá que la farmacia tenga facturas emitidas.
                    </p>
                  </div>
                </td>
              </tr>
            ) : pageItems.length === 0 ? (
              <tr>
                <td colSpan={7}>
                  <div className="flex flex-col items-center justify-center py-12">
                    <p className="text-sm font-bold text-slate-400">No hay facturas en esta página</p>
                  </div>
                </td>
              </tr>
            ) : (
              pageItems.map((f) => (
                <tr
                  key={f.id}
                  onClick={() => setSelectedDetailFactura(f)}
                  className="group cursor-pointer transition-all duration-200 hover:bg-[#F8FAFC] hover:shadow-[inset_0_1px_0_0_rgba(37,99,235,0.06)]"
                >
                  <td className="px-5 py-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-[#0F172A] font-mono tracking-tight">
                        {f.numero_control}
                      </span>
                      {ncPorFactura[f.id] && ncPorFactura[f.id].length > 0 && (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[#D97706]/10 text-[#D97706] border border-[#D97706]/20 text-[9px] font-bold uppercase tracking-wider">
                          NC
                        </span>
                      )}
                      {f.url_pdf && (
                        <span className="w-1.5 h-1.5 rounded-full bg-[#059669] shrink-0" title="PDF disponible" />
                      )}
                    </div>
                  </td>
                  <td className="px-5 py-3">
                    <span className="text-[11px] font-semibold text-slate-500 font-mono">
                      {formatDate(f.fecha_emision)}
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    <span className="text-xs font-semibold text-slate-700 block max-w-[180px] truncate" title={f.cliente_nombre}>
                      {f.cliente_nombre}
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    <span className="text-xs font-semibold text-slate-400 font-mono">{f.cliente_rif || "—"}</span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    <span className="text-xs font-bold text-[#1E3A5F] font-mono">
                      Bs {f.total_ves.toFixed(2)}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    <span className="text-[11px] font-semibold text-slate-500 font-mono">
                      $ {f.total_usd.toFixed(2)}
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    {/* Always visible: these used to be `opacity-0 group-hover`
                        only, so on a phone — and with a keyboard — they did not
                        exist (spec S5). Each one is at least 24×24 (S3 floor). */}
                    <div className="flex items-center justify-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      {f.url_pdf && (
                        <a
                          href={f.url_pdf}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-[#2563EB] hover:bg-[#2563EB]/5 transition-all duration-200"
                          title="Ver PDF"
                          aria-label={`Ver PDF de la factura ${f.numero_control}`}
                        >
                          <HiOutlineEye size={15} />
                        </a>
                      )}
                      <button
                        onClick={(e) => { e.stopPropagation(); setSelectedFactura(f); }}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-[#059669] hover:bg-[#059669]/5 transition-all duration-200"
                        title="Emitir Nota de Crédito"
                        aria-label={`Emitir nota de crédito de la factura ${f.numero_control}`}
                      >
                        <HiOutlineDocumentText size={15} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {!isLoading && visibleFacturas.length > 0 && totalPages > 1 && (
        <div className="flex items-center justify-between px-5 py-3 border-t border-[#E4E7EB] bg-[#F8FAFC]/50">
          <span className="text-[10px] font-semibold text-slate-400">
            {start + 1}–{Math.min(start + perPage, visibleFacturas.length)} de {visibleFacturas.length}
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage((p) => Math.max(p - 1, 1))}
              disabled={page === 1}
              className="px-2.5 py-1.5 text-[10px] font-bold text-slate-500 hover:text-[#1E3A5F] hover:bg-white rounded-lg transition-all duration-200 border border-transparent hover:border-[#E4E7EB] disabled:opacity-30 disabled:hover:text-slate-500 disabled:hover:bg-transparent disabled:hover:border-transparent"
            >
              Anterior
            </button>
            <div className="flex items-center gap-0.5">
              {Array.from({ length: Math.min(totalPages, 8) }).map((_, i) => {
                const pageNum = totalPages <= 8 ? i + 1 : (() => {
                  if (page <= 4) return i + 1;
                  if (page >= totalPages - 3) return totalPages - 7 + i;
                  return page - 4 + i;
                })();
                const isActive = page === pageNum;
                return (
                  <button
                    key={pageNum}
                    onClick={() => setPage(pageNum)}
                    className={`min-w-[28px] h-7 flex items-center justify-center text-[10px] font-bold rounded-lg transition-all duration-200 border ${
                      isActive
                        ? "bg-[#1E3A5F] text-white border-[#1E3A5F] shadow-sm"
                        : "text-slate-500 border-transparent hover:bg-white hover:border-[#E4E7EB]"
                    }`}
                  >
                    {pageNum}
                  </button>
                );
              })}
            </div>
            <button
              onClick={() => setPage((p) => Math.min(p + 1, totalPages))}
              disabled={page === totalPages}
              className="px-2.5 py-1.5 text-[10px] font-bold text-slate-500 hover:text-[#1E3A5F] hover:bg-white rounded-lg transition-all duration-200 border border-transparent hover:border-[#E4E7EB] disabled:opacity-30 disabled:hover:text-slate-500 disabled:hover:bg-transparent disabled:hover:border-transparent"
            >
              Siguiente
            </button>
          </div>
        </div>
      )}
    </div>

    {/* Phone: cards plus the compact pager instead of the 900px table (S7). The
        eight numbered buttons stay in the desktop pager above. */}
    <div className="flex flex-col gap-3 lg:hidden">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-bold text-slate-400">
          {isLoading ? "Cargando facturas..." : `${visibleFacturas.length} facturas`}
        </p>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isLoading}
          className="flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-[11px] font-black uppercase text-slate-500 transition-colors active:bg-slate-100 disabled:opacity-40"
        >
          <HiOutlineRefresh size={14} aria-hidden="true" className={isLoading ? "animate-spin" : ""} />
          Actualizar
        </button>
      </div>

      <FacturasCardList
        facturas={pageItems}
        isLoading={isLoading}
        ncPorFactura={ncPorFactura}
        onOpenDetail={setSelectedDetailFactura}
        onOpenNotaCredito={setSelectedFactura}
      />

      {!isLoading && visibleFacturas.length > 0 && totalPages > 1 && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-[11px] font-bold text-slate-400">
            Página {page} de {totalPages}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(p - 1, 1))}
              disabled={page === 1}
              className="min-h-11 rounded-xl border border-slate-200 bg-white px-4 text-[11px] font-black uppercase text-slate-500 transition-colors active:bg-slate-100 disabled:opacity-30"
            >
              Anterior
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(p + 1, totalPages))}
              disabled={page >= totalPages}
              className="min-h-11 rounded-xl border border-slate-200 bg-white px-4 text-[11px] font-black uppercase text-slate-500 transition-colors active:bg-slate-100 disabled:opacity-30"
            >
              Siguiente
            </button>
          </div>
        </div>
      )}
    </div>

    {/* The dialogs live outside the `hidden lg:block` container: a `display:none`
        ancestor would hide their fixed overlay too. */}
    {selectedDetailFactura && (
      <FacturaDetailDialog
        factura={selectedDetailFactura}
        onClose={() => setSelectedDetailFactura(null)}
        notasCredito={ncPorFactura[selectedDetailFactura.id] ?? []}
      />
    )}
    {selectedFactura && (
      <FacturaNotaCreditoDialog
        factura={selectedFactura}
        onClose={() => setSelectedFactura(null)}
        onSuccess={handleRefresh}
        // Una factura NO fiscal (modo `simple`) no se puede acreditar por TFHKA:
        // ese proveedor emitiría un comprobante sobre un documento que no existe y,
        // sin credencial, el operador se queda sin poder devolver.
        mode={
          usesDigitalBilling && selectedFactura.tipo_comprobante !== "no_fiscal"
            ? "tfhka"
            : "legacy"
        }
      />
    )}
    </>
  );
}
