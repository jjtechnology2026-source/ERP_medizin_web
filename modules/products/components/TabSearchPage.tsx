"use client";
import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { HiSearch, HiX, HiPlus, HiOutlineRefresh } from "react-icons/hi";
import { useProductsStore } from "@/modules/products/store/products.store";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { productsService } from "@/modules/products/api/products.service";
import RecordCard from "@/components/ui/record-card";
import { productTypeChipClass } from "@/modules/products/lib/catalog";
import type { Medication, ViewState } from "@/modules/products/types/products.types";

export default function CatalogSearchPage({
  setView,
  initialQuery,
}: {
  setView: (v: ViewState) => void;
  initialQuery?: string;
}) {
  const { inventory, catalog, fetchCatalog, isLoading, setCurrentMedicine, setEditMode } = useProductsStore();
  const { isDollar, getEffectiveRate } = useCurrencyStore();
  const rate = getEffectiveRate();
  const seed = typeof initialQuery === "string" ? initialQuery.trim() : "";
  const [query, setQuery] = useState(seed);
  const [debouncedQuery, setDebouncedQuery] = useState(seed);
  const [selectedMed, setSelectedMed] = useState<Medication | null>(null);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    fetchCatalog();
  }, [fetchCatalog]);

  // La búsqueda la resuelve el servidor (`/admin/products/search`, índice
  // full-text sobre `search_document`). El catálogo son ~40.000 productos y
  // desde el 12/12 el backend acota cada página a 100 filas: descargarlo entero
  // ya no es posible (devolvía 400) ni conveniente (eran ~18 MB por visita).
  const [serverResults, setServerResults] = useState<Medication[] | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  useEffect(() => {
    const term = debouncedQuery.trim();
    if (term.length < 2) {
      setServerResults(null);
      setIsSearching(false);
      return;
    }
    let cancelled = false;
    setIsSearching(true);
    productsService
      .searchProducts(term, 50)
      .then((page) => {
        if (!cancelled) setServerResults(page.medications);
      })
      .catch((error) => {
        // Sin red o error del motor se cae al catálogo en memoria, que sigue
        // sirviendo para los primeros cientos de productos.
        if (!cancelled) {
          console.error("[catalog search]", error);
          setServerResults(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery]);

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    setSelectedMed(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setDebouncedQuery(value);
    }, 200);
  }, []);

  const highlightMatch = (text: string, search: string) => {
    if (!search.trim() || !text) return text;
    const regex = new RegExp(`(${search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, "gi");
    const parts = text.split(regex);
    return parts.map((part, i) =>
      regex.test(part) ? <mark key={i} className="bg-yellow-200/60 text-slate-800 rounded-sm px-0.5">{part}</mark> : part
    );
  };

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const catalogList = useMemo(() => {
    const map = new Map<string, Medication>();

    catalog.forEach((m, idx) => {
      if (m.barCode) map.set(m.barCode, m);
      else map.set(`cat-${idx}`, m);
    });

    inventory.forEach((m, idx) => {
      if (m.barCode) map.set(m.barCode, m);
      else map.set(`inv-${idx}`, m);
    });

    return Array.from(map.values());
  }, [inventory, catalog]);

  const [filterInStock, setFilterInStock] = useState<string>("all");
  const [filterBrand, setFilterBrand] = useState<string>("all");
  const [filterDosage, setFilterDosage] = useState<string>("all");
  const [searchPage, setSearchPage] = useState(1);
  const pageSize = 10;

  const brands = useMemo(() => {
    const set = new Set<string>();
    catalogList.forEach(m => { if (m.brand) set.add(m.brand); });
    return Array.from(set).sort();
  }, [catalogList]);

  const dosages = useMemo(() => {
    const set = new Set<string>();
    catalogList.forEach(m => { if (m.dosage) set.add(m.dosage); });
    return Array.from(set).sort();
  }, [catalogList]);

  const normalizeStr = (str: string | undefined | null) => {
    if (!str) return "";
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  };

  // Lo que llega del servidor manda; el catálogo en memoria es el respaldo.
  const searchBase = useMemo(() => serverResults ?? catalogList, [serverResults, catalogList]);

  const filteredResults = useMemo(() => {
    const q = normalizeStr(debouncedQuery).trim();
    if (!q || q.length < 1) return [];
    let list = searchBase.filter(
      (m) =>
        normalizeStr(m.name).includes(q) ||
        normalizeStr(m.activeIngredient).includes(q) ||
        normalizeStr(m.barCode).includes(q) ||
        normalizeStr(m.brand).includes(q) ||
        normalizeStr(m.dosage).includes(q) ||
        normalizeStr(m.tablets).includes(q)
    );
    if (filterInStock === "yes") list = list.filter(m => m.stock > 0);
    else if (filterInStock === "no") list = list.filter(m => m.stock <= 0);
    if (filterBrand !== "all") list = list.filter(m => m.brand === filterBrand);
    if (filterDosage !== "all") list = list.filter(m => m.dosage === filterDosage);
    return list;
  }, [searchBase, debouncedQuery, filterInStock, filterBrand, filterDosage]);

  const suggestions = useMemo(() => filteredResults.slice(0, 4), [filteredResults]);

  const totalPages = Math.max(1, Math.ceil(filteredResults.length / pageSize));
  const safePage = Math.min(searchPage, totalPages);
  const paginatedResults = useMemo(
    () => filteredResults.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filteredResults, safePage, pageSize]
  );

  const handleSelectRow = (med: Medication) => {
    setSelectedMed(selectedMed?.barCode === med.barCode ? null : med);
    setShowSuggestions(false);
  };

  const handleAccept = async () => {
    if (!selectedMed) return;
    // El catálogo nacional no trae precio (siempre 0): si el producto YA está en el
    // inventario de la farmacia, usamos SU precio real para no arrancar el form en 0.
    let med = selectedMed;
    const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
    if (pharmacyId && selectedMed.barCode) {
      try {
        const page = await productsService.getCursorInventory(pharmacyId, {
          query: selectedMed.barCode,
          limit: 10,
        });
        med = page.medications.find((m) => m.barCode === selectedMed.barCode) ?? selectedMed;
      } catch {
        // búsqueda best-effort: si falla, seguimos con el catálogo
      }
    }
    setCurrentMedicine(med);
    setEditMode(false);
    setView("STOCK_FEATURES");
  };

  const formatPrice = (price: number) => {
    if (isDollar) return `$${price.toFixed(2)}`;
    return `Bs ${(price * rate).toFixed(2)}`;
  };

  return (
    <div className="w-full max-w-6xl mx-auto py-6 animate-in fade-in duration-300 space-y-6">
      <button
        onClick={() => setView("LIST")}
        className="flex items-center gap-2 text-slate-400 hover:text-slate-600 font-black text-[10px] uppercase tracking-wider transition-colors"
      >
        &lt; Regresar
      </button>

      <div className="space-y-2">
        <h1 className="text-3xl font-black text-slate-800 leading-tight">
          Agregar producto al inventario
        </h1>
        {/* Phone: the sentence and the refresh action used to share one row with
            neither `min-w-0` nor `shrink-0`, so at 358px they fought for space and
            the label wrapped mid-word (spec S7). Below `sm` they stack and the
            action keeps a 44px tap target (spec S3); from `sm` up the row is the
            one it always was (spec S4). */}
        <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3">
          <p className="min-w-0 text-blue-500 font-bold text-sm tracking-wide">
            Busca en el catálogo nacional de medicamentos y agrégalo a tu stock con precio e IVA.
          </p>
          {!isLoading && catalog.length > 0 && (
            <button
              onClick={() => fetchCatalog(true)}
              className="flex shrink-0 items-center gap-1 text-[10px] font-black text-slate-400 uppercase hover:text-blue-600 transition-colors cursor-pointer max-lg:min-h-11"
              title="Recargar catálogo"
            >
              <HiOutlineRefresh size={14} /> Recargar catálogo
            </button>
          )}
        </div>
      </div>

      <div className="relative max-w-3xl" ref={searchRef}>
        <HiSearch className="absolute left-5 top-1/2 -translate-y-1/2 text-slate-400 size-6" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            handleQueryChange(e.target.value);
            setShowSuggestions(true);
          }}
          onFocus={() => setShowSuggestions(true)}
          placeholder="Busca por nombre, principio activo, marca o código de barras..."
          className="w-full pl-14 pr-12 py-4 bg-slate-50 border border-slate-200 rounded-3xl outline-none text-base text-slate-700 placeholder:text-slate-400 focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all shadow-sm"
        />
        {query && (
          <button
            onClick={() => { handleQueryChange(""); setShowSuggestions(false); }}
            className="absolute right-5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition-colors"
          >
            <HiX size={20} />
          </button>
        )}

        {showSuggestions && suggestions.length > 0 && query.length > 1 && (
          <div className="absolute top-full left-0 right-0 mt-2 bg-white rounded-2xl shadow-xl border border-slate-100 overflow-hidden z-50">
            {suggestions.map((med, idx) => (
              <button
                key={med.barCode || idx}
                onClick={() => {
                  handleSelectRow(med);
                  setQuery(med.name);
                  setDebouncedQuery(med.name);
                }}
                className="w-full flex items-center gap-3 px-4 py-3 hover:bg-blue-50/50 transition-colors border-b border-slate-50 last:border-0 text-left"
              >
                <div className="size-10 shrink-0 bg-slate-50 rounded-xl border border-slate-100 overflow-hidden flex items-center justify-center">
                  {med.image ? (
                    <img src={med.image} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <span className="text-lg">💊</span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-slate-700 truncate">{med.name}</p>
                  <p className="text-[10px] text-slate-400 truncate">{med.activeIngredient} • {med.brand}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs font-black text-blue-600">{formatPrice(med.price)}</p>
                  <span className={`text-[9px] font-bold ${med.stock > 0 ? "text-emerald-600" : "text-slate-300"}`}>
                    {med.stock > 0 ? `${med.stock} en stock` : "Sin stock"}
                  </span>
                </div>
              </button>
            ))}
            {filteredResults.length > 4 && (
              <div className="px-4 py-2 text-center text-[10px] font-bold text-slate-400 border-t border-slate-50">
                {filteredResults.length - 4} resultados más
              </div>
            )}
          </div>
        )}
      </div>

      {isLoading && catalogList.length === 0 && (
        <div className="flex items-center justify-center py-12">
          <div className="flex flex-col items-center gap-3">
            <svg className="animate-spin h-8 w-8 text-blue-600" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
            </svg>
            <span className="text-sm font-bold text-slate-400">Cargando catálogo de productos...</span>
          </div>
        </div>
      )}

      {!isLoading && catalogList.length === 0 && (
        <div className="bg-white rounded-[2rem] shadow-sm border border-slate-100 p-12 text-center">
          <p className="text-sm font-bold text-slate-400">No se pudo cargar el catálogo de productos.</p>
          <p className="text-xs text-slate-300 mt-2">Verifica tu conexión o intenta nuevamente.</p>
          <button
            onClick={() => fetchCatalog()}
            className="mt-4 inline-flex items-center gap-2 text-xs font-black text-blue-600 uppercase hover:text-blue-700 transition-colors"
          >
            Reintentar
          </button>
        </div>
      )}

      {isLoading && catalog.length > 0 && (
        <div className="flex items-center gap-3 py-3 px-2">
          <svg className="animate-spin h-4 w-4 text-blue-500" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
          </svg>
          <span className="text-xs font-bold text-blue-500">
            Cargando catálogo... {catalog.length.toLocaleString()} productos
          </span>
        </div>
      )}

      {debouncedQuery && (
        <div className="space-y-4">
          {filteredResults.length > 0 && (
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 px-2">
              <p className="text-xs font-bold text-slate-400">
                <span className="text-blue-600 font-black">{filteredResults.length}</span> resultados para &quot;{debouncedQuery}&quot;
                {isSearching && <span className="ml-2 text-slate-300 font-bold">buscando…</span>}
                {selectedMed && <span className="ml-3 text-emerald-600 font-black">1 seleccionado</span>}
              </p>
              <div className="flex items-center gap-2 flex-wrap">
                <select value={filterInStock} onChange={e => { setFilterInStock(e.target.value); setSearchPage(1); }}
                  className="text-[10px] font-bold bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 outline-none text-slate-500">
                  <option value="all">Todo stock</option>
                  <option value="yes">Con stock</option>
                  <option value="no">Sin stock</option>
                </select>
                <select value={filterBrand} onChange={e => { setFilterBrand(e.target.value); setSearchPage(1); }}
                  className="text-[10px] font-bold bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 outline-none text-slate-500 max-w-[130px]">
                  <option value="all">Todas las marcas</option>
                  {brands.map(b => <option key={b} value={b}>{b}</option>)}
                </select>
                <select value={filterDosage} onChange={e => { setFilterDosage(e.target.value); setSearchPage(1); }}
                  className="text-[10px] font-bold bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 outline-none text-slate-500 max-w-[100px]">
                  <option value="all">Toda dosis</option>
                  {dosages.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
            </div>
          )}

          {filteredResults.length === 0 && query.length > 1 && (
            <div className="bg-white rounded-[2rem] shadow-sm border border-slate-100 p-12 text-center">
              <p className="text-sm font-bold text-slate-400">No se encontraron productos en el catálogo.</p>
              <p className="text-xs text-slate-300 mt-2">Intenta con otro término o crea el producto manualmente.</p>
              <button
                onClick={() => setView("CREATE_MANUAL")}
                className="mt-4 inline-flex items-center gap-2 text-xs font-black text-blue-600 uppercase hover:text-blue-700 transition-colors"
              >
                <HiPlus size={16} /> Crear producto manualmente
              </button>
            </div>
          )}

          {paginatedResults.length > 0 && (
            <div className="bg-white rounded-[40px] shadow-sm border border-slate-100 overflow-hidden">
              {/* Phone: one card per product with the fields the operator decides
                  with — name, presentation, price and stock — and the rest behind
                  the disclosure (spec S7). The seven-column table cannot fit a
                  390px screen and the shell clips horizontal overflow, so the
                  table below is desktop-only. */}
              <ul className="flex flex-col gap-2 p-3 lg:hidden">
                {paginatedResults.map((med, idx) => {
                  const isSelected = selectedMed?.barCode === med.barCode;
                  return (
                    <RecordCard
                      key={med.barCode || idx}
                      title={med.name}
                      subtitle={
                        <span className="font-mono">
                          {med.barCode}
                          {isSelected ? " · Seleccionado" : ""}
                        </span>
                      }
                      onSelect={() => handleSelectRow(med)}
                      className={isSelected ? "border-blue-400 bg-blue-50/60" : undefined}
                      fields={[
                        { label: "Presentación", value: med.tablets || "—" },
                        { label: "Precio", value: formatPrice(med.price), emphasis: "strong" },
                        {
                          label: "Stock",
                          value: (
                            <span className={med.stock > 0 ? "text-emerald-600" : "text-slate-400"}>
                              {med.stock > 0 ? `${med.stock} und` : "Sin stock"}
                            </span>
                          ),
                          emphasis: "strong",
                        },
                      ]}
                    >
                      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                        <div className="min-w-0">
                          <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                            Principio activo
                          </dt>
                          <dd className="truncate font-bold text-slate-600">
                            {med.activeIngredient || "—"}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                            Dosis
                          </dt>
                          <dd className="truncate font-bold text-slate-600">{med.dosage || "—"}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                            Marca
                          </dt>
                          <dd className="truncate font-bold text-slate-600">{med.brand || "—"}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                            Tipo
                          </dt>
                          <dd className="flex items-center gap-1.5 font-bold text-slate-600">
                            {med.productType ? (
                              <span
                                className={`rounded px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${productTypeChipClass(med.productType)}`}
                              >
                                {med.productType}
                              </span>
                            ) : (
                              "—"
                            )}
                            {med.controlled && (
                              <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[9px] font-black text-rose-600">
                                Rx
                              </span>
                            )}
                          </dd>
                        </div>
                      </dl>
                    </RecordCard>
                  );
                })}
              </ul>

              <div className="hidden lg:block overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-white border-b border-slate-100">
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Nombre</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Principio Activo</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Dosis</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Presentación</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Marca</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Precio</th>
                      <th className="px-6 py-4 text-[10px] font-black text-slate-500 uppercase tracking-widest">Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {paginatedResults.map((med, idx) => {
                      const isSelected = selectedMed?.barCode === med.barCode;
                      return (
                        <tr
                          key={med.barCode || idx}
                          onClick={() => handleSelectRow(med)}
                          className={`cursor-pointer transition-colors duration-150 ${
                            isSelected
                              ? "bg-blue-50 border-l-4 border-blue-500"
                              : "hover:bg-slate-50/60"
                          }`}
                        >
                          <td className="px-6 py-4">
                            <div className="flex items-center gap-3">
                              <div className="size-10 shrink-0 bg-slate-50 rounded-lg border border-slate-100 overflow-hidden flex items-center justify-center">
                                {med.image ? (
                                  <img src={med.image} alt="" className="w-full h-full object-cover" />
                                ) : (
                                  <span className="text-sm">💊</span>
                                )}
                              </div>
                              <div>
                                <p className="text-sm font-bold text-slate-700">{med.name}</p>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[9px] text-slate-400 font-mono">{med.barCode}</span>
                                  {med.productType && (
                                    <span
                                      className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded ${productTypeChipClass(med.productType)}`}
                                    >
                                      {med.productType}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-6 py-4 text-sm text-slate-600 font-medium">{med.activeIngredient || "-"}</td>
                          <td className="px-6 py-4 text-sm text-slate-600">{med.dosage || "-"}</td>
                          <td className="px-6 py-4 text-sm text-slate-600">{med.tablets || "-"}</td>
                          <td className="px-6 py-4">
                            <span className="text-sm font-bold text-slate-600">{med.brand || "-"}</span>
                          </td>
                          <td className="px-6 py-4">
                            <span className="text-sm font-black text-blue-600">{formatPrice(med.price)}</span>
                            {med.controlled && <span className="ml-2 text-[9px] font-black text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded">Rx</span>}
                          </td>
                          <td className="px-6 py-4">
                            <span className={`text-xs font-bold ${med.stock > 0 ? "text-emerald-600" : "text-slate-300"}`}>
                              {med.stock > 0 ? `${med.stock} und` : "Sin stock"}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {totalPages > 1 && (
                <div className="flex justify-between items-center px-6 py-4 border-t border-slate-100 bg-white max-lg:flex-wrap max-lg:gap-2 max-lg:px-3">
                  <span className="text-[10px] font-bold text-slate-400">
                    Página {safePage} de {totalPages} ({(safePage - 1) * pageSize + 1}-{Math.min(safePage * pageSize, filteredResults.length)} de {filteredResults.length})
                  </span>
                  {/* Phone: the same seven-page window, but with 44×44 targets and
                      a row that wraps instead of running past the card (spec S3). */}
                  <div className="flex gap-1.5 max-lg:flex-wrap max-lg:gap-2">
                    <button onClick={() => setSearchPage(p => Math.max(1, p - 1))} disabled={safePage === 1}
                      className="px-3 py-1.5 bg-white border border-slate-200 text-slate-500 rounded-xl text-[10px] font-black uppercase hover:border-blue-200 hover:text-blue-600 disabled:opacity-30 transition-all cursor-pointer max-lg:min-h-11 max-lg:px-4"
                    >Anterior</button>
                    {Array.from({ length: Math.min(totalPages, 7) }, (_, i) => {
                      const start = Math.max(1, Math.min(safePage - 3, totalPages - 6));
                      const p = start + i;
                      if (p > totalPages) return null;
                      return (
                        <button key={p} onClick={() => setSearchPage(p)}
                          className={`w-8 h-8 rounded-xl text-[11px] font-black transition-all cursor-pointer max-lg:min-h-11 max-lg:min-w-11 ${
                            safePage === p
                              ? "bg-blue-600 text-white shadow-md"
                              : "bg-white border border-slate-200 text-slate-500 hover:border-blue-200 hover:text-blue-600"
                          }`}
                        >{p}</button>
                      );
                    })}
                    <button onClick={() => setSearchPage(p => Math.min(totalPages, p + 1))} disabled={safePage === totalPages}
                      className="px-3 py-1.5 bg-white border border-slate-200 text-slate-500 rounded-xl text-[10px] font-black uppercase hover:border-blue-200 hover:text-blue-600 disabled:opacity-30 transition-all cursor-pointer max-lg:min-h-11 max-lg:px-4"
                    >Siguiente</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-4 px-2">
        <button
          onClick={() => setView("CREATE_MANUAL")}
          className="flex items-center gap-2 text-xs font-black text-blue-600 uppercase hover:text-blue-700 transition-colors"
        >
          <HiPlus size={16} /> ¿No encuentras el producto? Créalo manualmente
        </button>

        <button
          onClick={handleAccept}
          disabled={!selectedMed}
          className={`px-10 py-3.5 rounded-2xl font-black text-sm transition-all shadow-md ${
            selectedMed
              ? "bg-blue-600 text-white shadow-blue-100 hover:scale-105 active:scale-95 cursor-pointer"
              : "bg-slate-200 text-slate-400 shadow-none cursor-not-allowed"
          }`}
        >
          Aceptar y Configurar Stock
        </button>
      </div>
    </div>
  );
}
