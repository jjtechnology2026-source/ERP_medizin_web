"use client";
import { useState, useEffect, useMemo, useRef } from "react";
import { HiArrowLeft, HiOutlineCash, HiOutlineAdjustments, HiOutlineInformationCircle, HiOutlineCube, HiOutlineTag, HiOutlineShieldCheck, HiOutlineSearch, HiCheckCircle } from "react-icons/hi";
import { useProductsStore } from "@/modules/products/store/products.store";
import { useFormatCurrency } from "@/modules/core/hooks/useFormatCurrency";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import type { ViewState, Medication } from "@/modules/products/types/products.types";
import { productTypeChipClass, normalizeProductType, productTypeRules, resolveCategoryOptions, resolveSubcategoryOptions, CATEGORY_KEYS, CATEGORY_MAP } from "@/modules/products/lib/catalog";
import { useApiQuery } from "@/modules/core/hooks/useApi";
import { discountFieldFor } from "@/modules/products/lib/inventory-write";
import { sellingPrice, costFromPrice, isValidProfit, displayedChargePrice, effectiveVat, DEFAULT_VAT_PCT, profitFromPrice, minimumSellingPrice, derivePrice, chargePricePreview } from "@/modules/products/lib/pricing";
import { toBs2 } from "@/modules/cash-register/lib/money";

const VAT_OPTIONS = [0, 8, 16, 31] as const;
type TabType = "PRECIO_STOCK" | "INFO_ADICIONAL";

const FIELD_CLASS =
  "w-full px-4 py-3 bg-white border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400 disabled:bg-slate-100 disabled:text-slate-400";

const LABEL_CLASS = "text-[10px] font-black text-slate-400 uppercase tracking-wider ml-1";

/** Campos de catálogo editables en la pestaña "Detalles" (todos menos barCode/productType). */
interface DetailsDraft {
  brand: string;
  activeIngredient: string;
  dosage: string;
  tablets: string;
  category: string;
  subcategory: string;
  description: string;
  controlled: boolean;
  antibiotic: boolean;
}

export default function StockFeaturesForm({
  setView,
}: {
  setView: (v: ViewState) => void;
}) {
  const { currentMedicine, editMode, saveMedicine, setCurrentMedicine, updateMedicineDetails } = useProductsStore();
  const { parseInput, format } = useFormatCurrency();
  const { isDollar, getEffectiveRate } = useCurrencyStore();
  const rate = getEffectiveRate();
  const fmt = (v: number) => (Number.isFinite(v) ? format(v) : "—");

  const [activeTab, setActiveTab] = useState<TabType>("PRECIO_STOCK");
  const [priceWithoutVat, setPriceWithoutVat] = useState("");
  const [selectedVat, setSelectedVat] = useState<number>(DEFAULT_VAT_PCT);
  const [quantity, setQuantity] = useState("");
  const [minStock, setMinStock] = useState("");
  const [discount, setDiscount] = useState("");
  const [profit, setProfit] = useState("");
  // Precio final directo: el operador lo tipea y la ganancia se deriva de él.
  // La ganancia sigue siendo la fuente de verdad del payload.
  const [finalPriceInput, setFinalPriceInput] = useState("");
  const [finalPriceError, setFinalPriceError] = useState<string | null>(null);
  const [lote, setLote] = useState("");
  const [fechaVencimiento, setFechaVencimiento] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [details, setDetails] = useState<DetailsDraft>({
    brand: "",
    activeIngredient: "",
    dosage: "",
    tablets: "",
    category: "",
    subcategory: "",
    description: "",
    controlled: false,
    antibiotic: false,
  });
  const [isSavingDetails, setIsSavingDetails] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [showSuccessDialog, setShowSuccessDialog] = useState(false);

  const lastBarCodeRef = useRef<string | null | undefined>(null);

  useEffect(() => {
    if (!currentMedicine) return;
    if (lastBarCodeRef.current === currentMedicine.barCode) return;
    lastBarCodeRef.current = currentMedicine.barCode;
    setNameDraft(currentMedicine.name ?? "");
    setDetails({
      brand: currentMedicine.brand ?? "",
      activeIngredient: currentMedicine.activeIngredient ?? "",
      dosage: currentMedicine.dosage ?? "",
      tablets: currentMedicine.tablets ?? "",
      category: currentMedicine.category ?? "",
      subcategory: currentMedicine.subcategory ?? "",
      description: currentMedicine.description ?? "",
      controlled: Boolean(currentMedicine.controlled),
      antibiotic: Boolean(currentMedicine.antibiotic),
    });
    // Ausente/desconocido resuelve al default documentado 0 (no fabricar 16).
    const vat = effectiveVat(currentMedicine.vat);
    // "Costo (sin IVA)" es el costo (base_price); el precio de venta se deriva (costo + Ganancia% + IVA).
    // Fallback para productos viejos sin base_price: estimar el costo desde el precio guardado (quitando IVA y Ganancia).
    const storedCost = currentMedicine.basePrice;
    if (storedCost !== undefined) {
      setPriceWithoutVat(String(storedCost));
    } else if (currentMedicine.price && currentMedicine.price > 0) {
      const profitPct = currentMedicine.profitPercentage ?? 0;
      const estCost = costFromPrice(currentMedicine.price, profitPct, vat);
      setPriceWithoutVat(estCost.toFixed(2));
    } else {
      setPriceWithoutVat("");
    }
    setSelectedVat(vat);
    setQuantity(""); // ponytail: start empty — stock is added, not replaced
    setLote("");
    setFechaVencimiento("");
    setMinStock(String(currentMedicine.minimum ?? 0));
    setDiscount(currentMedicine.discount != null ? String(currentMedicine.discount) : "");
    setProfit(currentMedicine.profitPercentage !== undefined ? String(currentMedicine.profitPercentage) : "");
  }, [currentMedicine]);

  const profitInvalid = profit.trim() !== "" && !isValidProfit(parseInput(profit));

  // Ganancia efectiva: la tipeada o, con el campo vacío, la guardada — el payload omite
  // `profit_percentage` en ese caso y el backend conserva la ganancia ya persistida.
  // La tarjeta, el desglose y el rótulo usan este mismo número: un solo precio en pantalla.
  const profitFromStorage = profit.trim() === "" && currentMedicine?.profitPercentage !== undefined;
  const effectiveProfitPct = profitFromStorage
    ? (currentMedicine?.profitPercentage ?? 0)
    : parseInput(profit);

  const priceWithVat = useMemo(() => {
    const c = parseInput(priceWithoutVat); // costo
    return sellingPrice(c, effectiveProfitPct, selectedVat);
  }, [priceWithoutVat, selectedVat, effectiveProfitPct, parseInput]);

  const discountPercent = parseInput(discount);
  const hasDiscount = discountPercent > 0;

  const discountedPrice = useMemo(() => {
    if (!hasDiscount) return priceWithVat;
    return priceWithVat * (1 - discountPercent / 100);
  }, [priceWithVat, discountPercent, hasDiscount]);

  const base = parseInput(priceWithoutVat);
  const discountPct = hasDiscount ? discountPercent : 0;
  const priceWithProfit = isValidProfit(effectiveProfitPct) ? base / (1 - effectiveProfitPct / 100) : NaN;
  const ganancia = priceWithProfit - base;
  const subtotal = priceWithProfit * (1 - discountPct / 100);
  const iva = subtotal * selectedVat / 100;

  // Precio final que se cobrará al confirmar: manda la derivación en vivo
  // (costo + ganancia + IVA − descuento), no el precio que ya está guardado.
  // Sin costo, o con ganancia inválida, todavía no hay derivación y se muestra el persistido.
  const persistedChargePrice = displayedChargePrice(currentMedicine);
  const derivedFinalPrice =
    base > 0 && isValidProfit(effectiveProfitPct)
      ? derivePrice(base, effectiveProfitPct, selectedVat, discountPct)
      : undefined;
  const chargeFinalPrice = chargePricePreview(derivedFinalPrice, persistedChargePrice);
  const finalPriceUSD = chargeFinalPrice;
  const finalPriceVES = chargeFinalPrice * rate;

  // Precio final directo (con IVA): deriva la ganancia desde el precio tipeado.
  // `base` es el costo (sin IVA) y `discountPct` el descuento ya aplicado.
  const applyFinalPrice = (raw: string) => {
    setFinalPriceInput(raw);
    const typedPrice = parseInput(raw);
    if (raw.trim() === "") {
      setFinalPriceError(null);
      return;
    }
    if (!Number.isFinite(typedPrice) || typedPrice <= 0) {
      setFinalPriceError("Ingresá un precio final mayor a 0.");
      return;
    }
    if (base <= 0) {
      setFinalPriceError("Cargá primero el costo para calcular la ganancia.");
      return;
    }
    const floor = minimumSellingPrice(base, selectedVat, discountPct);
    if (typedPrice < floor) {
      setFinalPriceError(
        `Con IVA ${selectedVat}% el precio final no puede ser menor a $${floor.toFixed(2)} (costo + IVA).`,
      );
      return;
    }
    const derivedProfit = profitFromPrice(base, typedPrice, selectedVat, discountPct);
    if (derivedProfit === undefined) {
      setFinalPriceError("No se pudo calcular la ganancia para ese precio final.");
      return;
    }
    setFinalPriceError(null);
    setProfit(String(derivedProfit));
  };

  const handleSave = async () => {
    if (!currentMedicine?.name) return;
    if (profitInvalid) {
      setFeedback({ type: "error", message: "La utilidad debe ser ≥ 0 y < 100%." });
      return;
    }
    if (finalPriceError) {
      setFeedback({ type: "error", message: finalPriceError });
      return;
    }
    setIsSaving(true);
    setFeedback(null);

    const c = parseInput(priceWithoutVat); // costo
    const q = parseInput(quantity);
    const min = parseInput(minStock);

    // Descuento tri-state, igual que el DTO del backend: un número fija el valor
    // (`0` es un valor real), vacío limpia el descuento guardado y, si nunca hubo
    // descuento, el campo se omite para no escribir pricing de más.
    const discountField = discountFieldFor(discount, currentMedicine.discount, parseInput);

    // El FE no calcula ni envía el precio cobrado: el backend lo deriva de
    // base_price/profit/IVA/descuento. `price` queda en el valor persistido para
    // no competir con la derivación (la caja cobra ese precio guardado).
    const medicine: Medication = {
      ...(currentMedicine as Medication),
      name: nameDraft.trim() || (currentMedicine as Medication).name,
      stock: q,
      vat: selectedVat,
      minimum: min,
      discount: discountField,
      basePrice: c || undefined,
      profitPercentage: profit ? parseInput(profit) : undefined,
      lote: lote.trim() || undefined,
      fechaVencimiento: fechaVencimiento.trim() || undefined,
    };

    const success = await saveMedicine(medicine);
    if (success) {
      // Recargar desde el listado para que `currentMedicine` lleve el precio ya derivado
      // por el backend (el panel muestra el precio persistido, no la vista previa).
      try {
        const refreshed = await useProductsStore
          .getState()
          .findInventoryItem(medicine.barCode, { strict: true });
        if (refreshed) setCurrentMedicine(refreshed);
      } catch {
        // best-effort: el guardado ya tuvo éxito
      }
      setShowSuccessDialog(true);
    } else {
      setFeedback({
        type: "error",
        message: useProductsStore.getState().lastSaveError ?? "Error al guardar el producto",
      });
    }
    setIsSaving(false);
  };

  const handleSaveDetails = async () => {
    const barCode = currentMedicine?.barCode;
    if (!barCode) return;
    const trimmedName = nameDraft.trim();
    if (!trimmedName) {
      setFeedback({ type: "error", message: "El nombre comercial no puede quedar vacío." });
      return;
    }
    setIsSavingDetails(true);
    setFeedback(null);
    // Payload completo, armado desde el producto del servidor en el store: cada
    // campo se reenvía, incluso los que el tipo de producto no muestra, para que
    // el backend no borre columnas no editadas.
    const ok = await updateMedicineDetails(barCode, { name: trimmedName, ...details });
    if (ok) {
      setNameDraft(trimmedName);
      setFeedback({ type: "success", message: "Cambios guardados correctamente." });
    } else {
      setFeedback({
        type: "error",
        message: useProductsStore.getState().lastSaveError ?? "Error al guardar los cambios",
      });
    }
    setIsSavingDetails(false);
  };

  const handleCancel = () => {
    setCurrentMedicine(null);
    setView(editMode ? "LIST" : "SEARCH_CATALOG");
  };

  // El tipo de producto decide qué campos se muestran (`productTypeRules`). Acá es
  // de solo lectura: cambiarlo requiere el upsert de `/Medications/Create`.
  const detailsRules = productTypeRules(normalizeProductType(currentMedicine?.productType));

  const { data: categoriesResponse } = useApiQuery<{ categories: string[] }>(
    ["products", "categories"],
    "/admin/products/categories",
    { staleTime: 5 * 60 * 1000 },
  );

  const { data: subcategoriesResponse } = useApiQuery<{
    category: string;
    subcategories: string[];
  }>(
    ["products", "subcategories", details.category],
    "/admin/products/subcategories",
    {
      params: { category: details.category },
      enabled: !!details.category,
      staleTime: 5 * 60 * 1000,
    },
  );

  // La categoría guardada puede no estar en la lista vigente: se conserva como
  // opción para no borrarla al abrir el formulario.
  const categoryOptions = useMemo(() => {
    const base = resolveCategoryOptions(categoriesResponse?.categories, CATEGORY_KEYS);
    return details.category && !base.includes(details.category)
      ? [details.category, ...base]
      : base;
  }, [categoriesResponse, details.category]);

  const subcategoryOptions = useMemo(() => {
    const base = resolveSubcategoryOptions(
      subcategoriesResponse,
      CATEGORY_MAP[details.category] ?? [],
    );
    return details.subcategory && !base.includes(details.subcategory)
      ? [details.subcategory, ...base]
      : base;
  }, [subcategoriesResponse, details.category, details.subcategory]);

  // Buscador de subcategorías: Medicamentos pasó de 7 a 29 opciones y el select
  // nativo se vuelve incómodo de recorrer. Filtra la lista visible, no el valor
  // elegido: si la búsqueda deja fuera la opción actual, se mantiene arriba.
  const [subcategoryQuery, setSubcategoryQuery] = useState("");
  const subcategoryVisibles = useMemo(() => {
    const normalizar = (texto: string) =>
      texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const buscado = normalizar(subcategoryQuery.trim());
    const filtradas = buscado
      ? subcategoryOptions.filter((opcion) => normalizar(opcion).includes(buscado))
      : subcategoryOptions;
    return details.subcategory && !filtradas.includes(details.subcategory)
      ? [details.subcategory, ...filtradas]
      : filtradas;
  }, [subcategoryOptions, subcategoryQuery, details.subcategory]);

  const tabs: { key: TabType; label: string; icon: any }[] = [
    { key: "PRECIO_STOCK", label: "Precio, IVA y Stock", icon: HiOutlineCash },
    { key: "INFO_ADICIONAL", label: "Detalles", icon: HiOutlineInformationCircle },
  ];

  const medStock = currentMedicine?.stock ?? 0;
  const medMin = currentMedicine?.minimum ?? 0;
  const stockLevel = currentMedicine && medStock > 0 ? medStock <= medMin ? "low" : "ok" : "empty";
  const stockColors = { low: "text-rose-600 bg-rose-50 border-rose-200", ok: "text-emerald-600 bg-emerald-50 border-emerald-200", empty: "text-slate-400 bg-slate-50 border-slate-200" };

  return (
    <div className="w-full max-w-[1400px] mx-auto animate-in fade-in duration-500 space-y-6 px-2">
      <button
        onClick={handleCancel}
        className="flex items-center gap-2 text-slate-400 hover:text-blue-600 font-black text-[10px] uppercase tracking-wider transition-all cursor-pointer group"
      >
        <HiArrowLeft size={14} className="group-hover:-translate-x-1 transition-transform" /> Volver {editMode ? "al inventario" : "al catálogo"}
      </button>

      {/* Product Header */}
      <div className="bg-white rounded-[2.5rem] shadow-sm border border-slate-100 p-6 md:p-8">
        <div className="flex flex-col md:flex-row items-start md:items-center gap-6">
          <div className="size-20 md:size-24 shrink-0 bg-gradient-to-br from-blue-50 to-indigo-50 rounded-2xl border border-slate-100 overflow-hidden flex items-center justify-center">
            {currentMedicine?.image ? (
              <img src={currentMedicine.image} alt="" className="w-full h-full object-cover" />
            ) : (
              <span className="text-3xl">💊</span>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <h2 className="text-2xl md:text-3xl font-black text-slate-800 tracking-tight">
                  {currentMedicine?.name || "Producto sin nombre"}
                </h2>
                <p className="text-xs font-bold text-slate-400 uppercase tracking-widest mt-1">
                  {currentMedicine?.activeIngredient || ""} • {currentMedicine?.brand || ""}
                </p>
              </div>
              <div className={`px-4 py-1.5 rounded-xl border text-xs font-black uppercase tracking-wider ${stockColors[stockLevel]}`}>
                {stockLevel === "low" ? "Stock Bajo" : stockLevel === "ok" ? "En Stock" : "Sin Stock"}
              </div>
            </div>
            <div className="flex items-center gap-3 mt-3 flex-wrap">
              {currentMedicine?.productType && (
                <span className={`text-[10px] font-black uppercase tracking-wider px-3 py-1 rounded-lg ${productTypeChipClass(currentMedicine.productType)}`}>
                  {currentMedicine.productType}
                </span>
              )}
              <span className="text-[10px] font-mono font-bold text-blue-600 bg-blue-50 px-3 py-1 rounded-lg">{currentMedicine?.barCode || "Sin código"}</span>
              <span className="text-[10px] font-bold text-slate-400 bg-slate-50 px-3 py-1 rounded-lg">{currentMedicine?.category || "General"}</span>
              {currentMedicine?.dosage && <span className="text-[10px] font-bold text-slate-400 bg-slate-50 px-3 py-1 rounded-lg">{currentMedicine.dosage}</span>}
              {currentMedicine?.tablets && <span className="text-[10px] font-bold text-slate-400 bg-slate-50 px-3 py-1 rounded-lg">{currentMedicine.tablets}</span>}
              {currentMedicine?.controlled && <span className="text-[10px] font-black text-rose-600 bg-rose-50 px-3 py-1 rounded-lg">Controlado</span>}
              {currentMedicine?.antibiotic && <span className="text-[10px] font-black text-amber-600 bg-amber-50 px-3 py-1 rounded-lg">Antibiótico</span>}
            </div>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="bg-white rounded-[2.5rem] shadow-sm border border-slate-100 p-2">
        <div className="flex gap-1 bg-slate-50 rounded-2xl p-1">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`flex items-center justify-center gap-2 flex-1 py-3.5 rounded-xl text-[11px] font-black uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === tab.key
                    ? "bg-white text-blue-600 shadow-sm"
                    : "text-slate-400 hover:text-slate-600"
                }`}
              >
                <Icon size={16} /> {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab Content */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-8 items-start">
        <div className="lg:col-span-3 bg-white rounded-[2.5rem] shadow-sm border border-slate-100 p-6 md:p-8 space-y-6">
          {activeTab === "PRECIO_STOCK" && (
            <div className="space-y-6">
              <div className="flex items-center gap-2 pb-4 border-b border-slate-100">
                <span className="p-2 bg-blue-50 text-blue-600 rounded-xl"><HiOutlineCash size={20} /></span>
                <h3 className="text-lg font-black text-slate-800">Precio, IVA y Stock</h3>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Costo (sin IVA)</label>
                  <div className="relative">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 font-bold">$</span>
                    <input
                      type="text" inputMode="decimal" value={priceWithoutVat}
                      onChange={(e) => {
                        setFinalPriceInput("");
                        setFinalPriceError(null);
                        setPriceWithoutVat(e.target.value);
                      }}
                      placeholder="0.00"
                      className="w-full pl-8 pr-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Tasa de IVA</label>
                  <div className="grid grid-cols-4 gap-1.5">
                    {VAT_OPTIONS.map((v) => (
                      <button key={v} type="button" onClick={() => {
                        setFinalPriceInput("");
                        setFinalPriceError(null);
                        setSelectedVat(v);
                      }}
                        className={`py-3 rounded-xl font-black text-xs transition-all cursor-pointer ${
                          selectedVat === v
                            ? "bg-blue-600 text-white shadow-md shadow-blue-100"
                            : "bg-slate-50 border border-slate-200/50 text-slate-500 hover:bg-slate-100"
                        }`}
                      >{v}%</button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="bg-emerald-50 rounded-3xl p-6 border border-emerald-100">
                <span className="text-[10px] font-black text-emerald-700 uppercase tracking-widest">Precio Final (se cobrará)</span>
                <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-2 mt-1">
                  <p className="text-3xl font-black text-emerald-700">
                    ${chargeFinalPrice.toFixed(2)}
                  </p>
                  <p className="text-sm font-black text-emerald-600">
                    {toBs2(chargeFinalPrice * rate).toFixed(2)} Bs
                  </p>
                </div>
                <p className="text-[10px] text-emerald-600/70 font-medium mt-2">
                  Costo + ganancia + IVA − descuento. Al confirmar es el precio que cobra la caja registradora.
                </p>
                {chargeFinalPrice !== persistedChargePrice && (
                  <p className="text-[10px] text-emerald-700/80 font-bold mt-1">
                    En inventario ahora: ${persistedChargePrice.toFixed(2)} — cambia cuando confirmás.
                  </p>
                )}
              </div>

              <div className="bg-gradient-to-br from-blue-50 to-indigo-50/50 rounded-3xl p-6 border border-blue-100">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div>
                    <span className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Desglose</span>
                    {hasDiscount ? (
                      <div>
                        <p className="text-lg font-bold text-slate-400 line-through">{fmt(priceWithVat)}</p>
                        <p className="text-3xl font-black text-emerald-600 mt-0.5">
                          {fmt(discountedPrice)}
                          <span className="ml-2 px-2 py-0.5 bg-emerald-100 rounded-lg text-[11px] font-black text-emerald-700">-{discountPercent}%</span>
                        </p>
                      </div>
                    ) : (
                      <p className="text-3xl font-black text-slate-800 mt-1">{fmt(priceWithVat)}</p>
                    )}
                    <div className="mt-4 space-y-1.5 pt-4 border-t border-blue-100/70">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-bold text-slate-500">Costo (sin IVA)</span>
                        <span className="font-black text-slate-700">{format(base)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-bold text-slate-500">
                          Ganancia {effectiveProfitPct}%{profitFromStorage ? " (guardada)" : ""}
                        </span>
                        <span className="font-black text-blue-600">{fmt(ganancia)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-bold text-slate-500">Precio de venta (sin IVA)</span>
                        <span className="font-black text-slate-700">{fmt(priceWithProfit)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-bold text-slate-500">IVA {selectedVat}%</span>
                        <span className="font-black text-indigo-600">{fmt(iva)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-col text-xs font-bold text-slate-500 gap-1 border-t md:border-t-0 md:border-l border-blue-100 pt-3 md:pt-0 md:pl-6">
                    <span>USD: <strong className="text-blue-600 font-black">{Number.isFinite(finalPriceUSD) ? `$${finalPriceUSD.toFixed(2)}` : "—"}</strong></span>
                    <span>VES: <strong className="text-indigo-600 font-black">{Number.isFinite(finalPriceVES) ? `${finalPriceVES.toFixed(2)} Bs` : "—"}</strong></span>
                  </div>
                </div>
              </div>

              <div className="border-t border-slate-100 pt-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">
                      Agregar al stock (+)
                      {medStock > 0 && <span className="ml-2 font-normal text-[10px] text-slate-400">(actual: {medStock})</span>}
                    </label>
                    <input type="text" inputMode="numeric" value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                      placeholder="0"
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Stock Mínimo (Alerta)</label>
                    <input type="text" inputMode="numeric" value={minStock}
                      onChange={(e) => setMinStock(e.target.value)}
                      placeholder="0"
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Descuento (%)</label>
                    <input type="text" inputMode="decimal" value={discount}
                      onChange={(e) => setDiscount(e.target.value)}
                      placeholder="0"
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Ganancia (%)</label>
                    <input type="text" inputMode="decimal" value={profit}
                      onChange={(e) => {
                        setFinalPriceInput("");
                        setFinalPriceError(null);
                        setProfit(e.target.value);
                      }}
                      placeholder="0"
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                    {profitInvalid && (
                      <p className="text-[10px] font-bold text-rose-600 ml-1">La utilidad debe ser ≥ 0 y &lt; 100%.</p>
                    )}
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">Precio final (con IVA)</label>
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 font-bold">$</span>
                      <input
                        type="text" inputMode="decimal" value={finalPriceInput}
                        onChange={(e) => applyFinalPrice(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-8 pr-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                      />
                    </div>
                    {finalPriceError && (
                      <p className="text-[10px] font-bold text-rose-600 ml-1">{finalPriceError}</p>
                    )}
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">
                      Lote
                      <span className="ml-2 font-normal text-[10px] text-slate-400">(opcional)</span>
                    </label>
                    <input type="text" value={lote}
                      onChange={(e) => setLote(e.target.value)}
                      placeholder="ej: L-2026-001"
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-black text-slate-500 uppercase tracking-widest ml-1">
                      Vencimiento
                      <span className="ml-2 font-normal text-[10px] text-slate-400">(opcional)</span>
                    </label>
                    <input type="date" value={fechaVencimiento}
                      onChange={(e) => setFechaVencimiento(e.target.value)}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200/60 rounded-2xl text-sm font-bold text-slate-700 outline-none focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 transition-all placeholder:text-slate-400"
                    />
                  </div>
                </div>

                <div className="bg-slate-50 rounded-3xl p-5 border border-slate-100 mt-4">
                  <div className="flex items-center gap-4">
                    <div className="p-3 bg-white rounded-2xl shadow-sm">
                      <HiOutlineCube size={24} className="text-blue-600" />
                    </div>
                    <div>
                      <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Valor total del stock</span>
                      <p className="text-xl font-black text-slate-800 mt-1">{fmt(discountedPrice * (parseInput(quantity) || 0))}</p>
                      <p className="text-[10px] text-slate-400 font-medium">
                        {parseInput(quantity) || 0} unidades x {fmt(discountedPrice)} c/u
                        {hasDiscount && <span className="block text-emerald-600 font-bold">(con {discountPercent}% desc.)</span>}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "INFO_ADICIONAL" && (
            <div className="space-y-6">
              <div className="flex items-center gap-2 pb-4 border-b border-slate-100">
                <span className="p-2 bg-blue-50 text-blue-600 rounded-xl"><HiOutlineInformationCircle size={20} /></span>
                <h3 className="text-lg font-black text-slate-800">Información del Producto</h3>
              </div>

              {currentMedicine ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="md:col-span-2 space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-name">Nombre comercial</label>
                      <input
                        id="detail-name"
                        type="text"
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        placeholder="Nombre con el que se vende"
                        className={FIELD_CLASS}
                      />
                    </div>

                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-barcode">Código de barras</label>
                      <input
                        id="detail-barcode"
                        type="text"
                        value={currentMedicine.barCode ?? ""}
                        disabled
                        className={`${FIELD_CLASS} font-mono`}
                      />
                      <p className="text-[10px] text-slate-400 font-medium ml-1">
                        No se puede modificar: identifica el producto en inventario, lotes y ventas.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-brand">Marca / Laboratorio</label>
                      <input
                        id="detail-brand"
                        type="text"
                        value={details.brand}
                        onChange={(e) => setDetails((prev) => ({ ...prev, brand: e.target.value }))}
                        placeholder="ej: Roemmers"
                        className={FIELD_CLASS}
                      />
                    </div>

                    {detailsRules.activeIngredient.visible && (
                      <div className="space-y-2">
                        <label className={LABEL_CLASS} htmlFor="detail-active-ingredient">
                          {detailsRules.activeIngredient.label}
                        </label>
                        <input
                          id="detail-active-ingredient"
                          type="text"
                          value={details.activeIngredient}
                          onChange={(e) => setDetails((prev) => ({ ...prev, activeIngredient: e.target.value }))}
                          className={FIELD_CLASS}
                        />
                      </div>
                    )}

                    {detailsRules.tablets.visible && (
                      <div className="space-y-2">
                        <label className={LABEL_CLASS} htmlFor="detail-tablets">{detailsRules.tablets.label}</label>
                        <input
                          id="detail-tablets"
                          type="text"
                          value={details.tablets}
                          onChange={(e) => setDetails((prev) => ({ ...prev, tablets: e.target.value }))}
                          placeholder="ej: Caja x 20 comprimidos"
                          className={FIELD_CLASS}
                        />
                      </div>
                    )}

                    {detailsRules.dosage.visible && (
                      <div className="space-y-2">
                        <label className={LABEL_CLASS} htmlFor="detail-dosage">Dosis / Concentración</label>
                        <input
                          id="detail-dosage"
                          type="text"
                          value={details.dosage}
                          onChange={(e) => setDetails((prev) => ({ ...prev, dosage: e.target.value }))}
                          placeholder="ej: 400mg"
                          className={FIELD_CLASS}
                        />
                      </div>
                    )}

                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-category">Categoría</label>
                      <select
                        id="detail-category"
                        value={details.category}
                        onChange={(e) =>
                          setDetails((prev) => ({ ...prev, category: e.target.value, subcategory: "" }))
                        }
                        className={FIELD_CLASS}
                      >
                        <option value="">Sin categoría</option>
                        {categoryOptions.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-subcategory">Subcategoría</label>
                      <div className="relative">
                        <HiOutlineSearch
                          size={14}
                          className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                        />
                        <input
                          type="text"
                          value={subcategoryQuery}
                          onChange={(e) => setSubcategoryQuery(e.target.value)}
                          placeholder="Buscar subcategoría…"
                          className={`${FIELD_CLASS} pl-9`}
                          aria-label="Buscar subcategoría"
                        />
                      </div>
                      <select
                        id="detail-subcategory"
                        value={details.subcategory}
                        onChange={(e) => setDetails((prev) => ({ ...prev, subcategory: e.target.value }))}
                        className={FIELD_CLASS}
                      >
                        <option value="">Sin subcategoría</option>
                        {subcategoryVisibles.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    </div>

                    <div className="md:col-span-2 space-y-2">
                      <label className={LABEL_CLASS} htmlFor="detail-description">Descripción</label>
                      <textarea
                        id="detail-description"
                        rows={3}
                        value={details.description}
                        onChange={(e) => setDetails((prev) => ({ ...prev, description: e.target.value }))}
                        placeholder="Notas internas del producto"
                        className={`${FIELD_CLASS} resize-none`}
                      />
                    </div>

                    {(detailsRules.controlled.visible || detailsRules.antibiotic.visible) && (
                      <div className="md:col-span-2 flex flex-wrap gap-3">
                        {detailsRules.controlled.visible && (
                          <label className="flex items-center gap-3 px-4 py-3 bg-slate-50 rounded-2xl border border-slate-100 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={details.controlled}
                              onChange={(e) => setDetails((prev) => ({ ...prev, controlled: e.target.checked }))}
                              className="size-4 accent-rose-600 cursor-pointer"
                            />
                            <span className="text-xs font-black text-slate-600 uppercase tracking-wider">Controlado</span>
                          </label>
                        )}
                        {detailsRules.antibiotic.visible && (
                          <label className="flex items-center gap-3 px-4 py-3 bg-slate-50 rounded-2xl border border-slate-100 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={details.antibiotic}
                              onChange={(e) => setDetails((prev) => ({ ...prev, antibiotic: e.target.checked }))}
                              className="size-4 accent-amber-600 cursor-pointer"
                            />
                            <span className="text-xs font-black text-slate-600 uppercase tracking-wider">Antibiótico</span>
                          </label>
                        )}
                      </div>
                    )}
                  </div>

                  <p className="text-[10px] text-slate-400 font-medium ml-1">
                    Tipo de producto ({normalizeProductType(currentMedicine.productType)}): se define al crear el producto.
                  </p>
                </div>
              ) : (
                <p className="text-slate-400 text-sm font-semibold py-8 text-center">No hay información del producto</p>
              )}
            </div>
          )}
        </div>

        {/* Sidebar */}
        <div className="lg:col-span-2 space-y-4">
          <div className="bg-white rounded-[2.5rem] shadow-sm border border-slate-100 p-6 space-y-4">
            <h4 className="text-xs font-black text-slate-500 uppercase tracking-widest">Resumen rápido</h4>
            <div className="space-y-3">
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl">
                <span className="text-xs font-bold text-slate-400">Stock actual</span>
                <span className={`text-sm font-black ${stockLevel === "low" ? "text-rose-600" : "text-slate-800"}`}>
                  {currentMedicine?.stock ?? 0} und
                </span>
              </div>
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl">
                <span className="text-xs font-bold text-slate-400">Stock mínimo</span>
                <span className="text-sm font-black text-slate-800">{currentMedicine?.minimum ?? 0} und</span>
              </div>
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl">
                <span className="text-xs font-bold text-slate-400">Precio unitario (cobrado)</span>
                <span className="text-sm font-black text-emerald-600">{fmt(displayedChargePrice(currentMedicine))}</span>
              </div>
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl">
                <span className="text-xs font-bold text-slate-400">IVA aplicado</span>
                <span className="text-sm font-black text-slate-800">{selectedVat}%</span>
              </div>
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl">
                <span className="text-xs font-bold text-slate-400">Descuento</span>
                <span className="text-sm font-black text-slate-800">{discount || "0"}%</span>
              </div>
            </div>
          </div>

          {feedback && (
            <div className={`px-4 py-3.5 rounded-2xl text-xs font-bold ${
              feedback.type === "success"
                ? "bg-emerald-50 text-emerald-700 border border-emerald-100"
                : "bg-red-50 text-red-700 border border-red-100"
            } animate-in slide-in-from-top-2 duration-300`}>
              {feedback.message}
            </div>
          )}

          <div className="flex gap-3">
            <button onClick={handleCancel} type="button"
              className="flex-1 py-3.5 bg-slate-100 text-slate-500 rounded-2xl font-black text-sm hover:bg-slate-200 transition-all active:scale-95 cursor-pointer">
              Cancelar
            </button>
            <button
              onClick={activeTab === "INFO_ADICIONAL" ? handleSaveDetails : handleSave}
              disabled={isSaving || isSavingDetails || !currentMedicine?.name}
              type="button"
              className="flex-1 py-3.5 bg-blue-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-100 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer">
              {activeTab === "INFO_ADICIONAL"
                ? isSavingDetails ? "Guardando..." : "Guardar cambios"
                : isSaving ? "Guardando..." : editMode ? "Actualizar Stock" : "Confirmar"}
            </button>
          </div>
        </div>
      </div>

      {showSuccessDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-white rounded-[2.5rem] p-8 shadow-2xl max-w-sm w-full mx-4 text-center space-y-5 animate-in zoom-in-95 duration-200">
            <div className="w-16 h-16 bg-emerald-100 rounded-full flex items-center justify-center mx-auto">
              <HiCheckCircle className="text-emerald-500" size={36} />
            </div>
            <div className="space-y-2">
              <h3 className="text-xl font-black text-slate-800">Producto Agregado</h3>
              <p className="text-sm text-slate-400 font-medium leading-relaxed">
                El producto se agregó al inventario correctamente{editMode ? " (actualizado)" : ""}.
              </p>
            </div>
            <button
              onClick={() => {
                setShowSuccessDialog(false);
                setCurrentMedicine(null);
                setView("LIST");
              }}
              className="w-full py-3.5 bg-blue-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-100 hover:scale-[1.02] active:scale-95 transition-all cursor-pointer"
            >
              Ver inventario
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
