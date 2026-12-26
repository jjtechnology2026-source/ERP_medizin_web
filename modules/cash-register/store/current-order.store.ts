import { create } from "zustand";
import { ulid } from "ulid";
import type { Payment, PaymentMethod, CashPayment, DollarPayment, CardPayment, MobilePayment, BiopagoPayment, CasheaPayment, DivisaElectronicaPayment, PendingQuote } from "@/modules/cash-register/types/cashier.types";
import type { Medication, Order } from "@/modules/orders/types/orders";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { toBs2 } from "@/modules/cash-register/lib/money";
import { computeFiscalTotals } from "@/modules/cash-register/lib/fiscal-totals";
import { hasUsableBarcode, normalizeBarcode } from "@/modules/cash-register/lib/barcode";

interface CurrentOrderState {
  orders: Order[];
  currentOrderIndex: number;
  /** Producto "Bolsa y empaque" de la farmacia: se precarga en toda orden nueva. */
  bolsaEmpaque: Medication | null;
  selectedPaymentMethod: PaymentMethod;
  activePaymentMethods: PaymentMethod[];
  payments: Record<PaymentMethod, Payment>;
}

interface CurrentOrderActions {
  newOrder: () => void;
  /**
   * Estrena identificador para el carrito actual sin tocar su contenido.
   *
   * El id del carrito ES la clave primaria de la fila que se escribe en
   * `orders`, y una cotizacion o nota de entrega ya escribe esa fila. Si el
   * cajero guarda el presupuesto y despues cobra el MISMO carrito, el INSERT
   * de la venta choca con la cotizacion (`Database record ... already exists`)
   * y la venta se pierde con el comprobante fiscal ya impreso. Renovar el id
   * despues de guardar el documento derivado deja el carrito en pantalla y le
   * da a la venta una clave nueva.
   */
  renewOrderId: () => void;
  deleteOrder: () => void;
  deleteOrderAt: (index: number) => void;
  deleteAllOrders: () => void;
  switchOrder: (index: number) => void;
  addMedication: (med: Medication, quantity: number) => { success: boolean; error?: string };
  removeMedication: (index: number) => void;
  /**
   * Guarda la bolsa de empaque de la farmacia y la precarga en las ordenes que
   * ya existan vacias. `null` = la farmacia no tiene bolsa: las ordenes siguen
   * naciendo vacias.
   */
  setBolsaEmpaque: (med: Medication | null) => void;
  updateQuantity: (index: number, quantity: number) => { success: boolean; error?: string };
  setCustomerField: (field: string, value: string) => void;
  setPaymentMethod: (method: PaymentMethod) => void;
  togglePaymentMethod: (method: PaymentMethod) => void;
  setPayment: (payment: Payment) => void;
  autoDistributePayment: (total: number, rate: number) => void;
  getCurrentOrder: () => Order;
  getComputedTotals: () => { subtotal: number; totalVat: number; total: number; totalBs: number; itemCount: number; exemptTotal: number; taxableBase: number; vatByRate: Record<number, number>; exemptTotalBs: number; taxableBaseBs: number; vatByRateBs: Record<number, number>; totalVatBs: number };
  getPaymentsForInvoice: () => Payment[];
  /** Construye un ModelOrder listo para POST /orders/local o /insertorder.
   *  `saleStatus="Quoted"` arma una cotización: rate/totales/items congelados,
   *  sin pagos ni campos fiscales. */
  buildModelOrder: (profile: Record<string, any>, saleStatus?: "Completed" | "Quoted" | "DeliveryNote") => Record<string, any> | null;
  resetPayments: () => void;
  clearCurrentOrder: () => void;
  /** Carga una cotización en la orden actual: reemplaza medications/client/rate/
   *  farmacia y resetea pagos. La orden quedará como venta normal (Pending), no Quoted. */
  hydrateFromQuote: (quote: PendingQuote) => void;
}

/**
 * Id del carrito = clave del record `orders`.
 *
 * ULID y no `Date.now()`: monotono dentro del mismo milisegundo (dos carritos
 * abiertos seguidos no comparten clave) y unico sin depender del reloj de la
 * terminal. El prefijo `ORD-` se conserva porque el backend y el libro lo leen
 * (`trim_start_matches("ORD-")` en `facturacio`) y hace legible el log.
 */
function newOrderId(): string {
  return `ORD-${ulid()}`;
}

/**
 * Linea de bolsa lista para precargar en un carrito nuevo, o `null` si no hay
 * bolsa que precargar.
 *
 * - Solo con `stock >= 1`: la bolsa no se precarga si la farmacia la tiene
 *   agotada. Va directo a `medications`, sin pasar por el guard de
 *   `addMedication`.
 * - Codigo normalizado igual que en `addMedication`: si el cajero escanea la
 *   misma bolsa, cae sobre esta linea y no se duplica el renglon.
 * - `quantity: 1`: es una linea normal del carrito; la X la quita como a
 *   cualquier producto y no se vuelve a agregar dentro de la misma venta.
 */
function bolsaLine(bolsa: Medication | null | undefined): Medication | null {
  if (!bolsa) return null;
  if (Number(bolsa.stock) < 1) return null;
  if (!hasUsableBarcode(bolsa.barCode)) return null;
  return { ...bolsa, barCode: normalizeBarcode(bolsa.barCode), quantity: 1 };
}

function createEmptyOrder(bolsa: Medication | null = null): Order {
  const line = bolsaLine(bolsa);
  return {
    date: new Date().toISOString(),
    id: newOrderId(),
    nameGroup: "",
    idAgent: "",
    nameAgent: "",
    idPharmacy: "",
    idGroup: "",
    medications: line ? [line] : [],
    totalreal: 0,
    totalsystem: 0,
    rifEmisor: "",
    client: { id: "", documento: "", name: "", email: "", direccion: "", phone: "", tipo_documento: "" },
    payments: [],
    rate: 1,
    gender: "",
    saleStatus: "Pending",
    isControlled: false,
    saleType: "local",
    address: "",
    pharmacy: "",
    facturacion: { success: false, numero_control: null, resp: null, error: null },
    observation: null,
  };
}

function createDefaultPayments(): Record<PaymentMethod, Payment> {
  return {
    efectivo: { type: "efectivo", amount: 0, change: 0 },
    dolares: { type: "dolares", amount: 0, change: 0 },
    tarjeta: { type: "tarjeta", amount: 0, punto: "", cardType: "", reference: "" },
    pagomovil: { type: "pagomovil", amount: 0, reference: "", bank: "" },
    biopago: { type: "biopago", amount: 0, reference: "", bank: "" },
    cashea: { type: "cashea", amount: 0, bankAccountId: undefined },
    credito: { type: "credito", amount: 0 },
    divisa_electronica: { type: "divisa_electronica", amount: 0 },
  };
}

type CurrentOrderStore = CurrentOrderState & CurrentOrderActions;

export const useCurrentOrderStore = create<CurrentOrderStore>()((set, get) => ({
  orders: [createEmptyOrder()],
  currentOrderIndex: 0,
  bolsaEmpaque: null,
  selectedPaymentMethod: "efectivo",
  activePaymentMethods: ["efectivo"],
  payments: createDefaultPayments(),

  newOrder: () => {
    set((s) => ({
      orders: [...s.orders, createEmptyOrder(s.bolsaEmpaque)],
      currentOrderIndex: s.orders.length,
      payments: createDefaultPayments(),
      activePaymentMethods: ["efectivo"],
    }));
  },

  setBolsaEmpaque: (med) => {
    set((s) => {
      const line = bolsaLine(med);
      // Solo la orden que todavia esta vacia la recibe: una venta en curso (o
      // una donde el cajero ya quito la bolsa con la X) no se toca.
      const orders = line
        ? s.orders.map((o) =>
            o.medications.length === 0 ? { ...o, medications: [line] } : o
          )
        : s.orders;
      return { bolsaEmpaque: med, orders };
    });
  },

  renewOrderId: () => {
    set((s) => ({
      orders: s.orders.map((o, i) =>
        i === s.currentOrderIndex ? { ...o, id: newOrderId() } : o,
      ),
    }));
  },

  deleteOrder: () => {
    set((s) => {
      const updated = s.orders.filter((_, i) => i !== s.currentOrderIndex);
      const newIndex = Math.min(s.currentOrderIndex, updated.length - 1);
      return {
        orders: updated.length === 0 ? [createEmptyOrder(s.bolsaEmpaque)] : updated,
        currentOrderIndex: newIndex,
      };
    });
  },

  deleteOrderAt: (index) => {
    set((s) => {
      // Siempre queda una orden: borrar la ultima dejaria la caja sin nada que
      // cobrar y el resto de la pantalla asume que hay una.
      if (s.orders.length <= 1) return s;
      if (index < 0 || index >= s.orders.length) return s;

      const updated = s.orders.filter((_, i) => i !== index);
      // Si se borra la activa, la seleccion se corre a la vecina de la derecha
      // (o a la ultima si se borro la final). Si se borra una anterior, la
      // activa se mantiene pero cambia de indice.
      const currentOrderIndex =
        index < s.currentOrderIndex
          ? s.currentOrderIndex - 1
          : Math.min(s.currentOrderIndex, updated.length - 1);

      // `payments` es compartido entre ordenes y `switchOrder` lo reinicia: si se
      // borra la orden activa, los montos cobrados no pueden viajar a otra.
      const deletingActive = index === s.currentOrderIndex;
      return {
        orders: updated,
        currentOrderIndex,
        ...(deletingActive
          ? { payments: createDefaultPayments(), activePaymentMethods: ["efectivo"] as PaymentMethod[] }
          : {}),
      };
    });
  },

  deleteAllOrders: () => {
    const { bolsaEmpaque } = get();
    set({ orders: [createEmptyOrder(bolsaEmpaque)], currentOrderIndex: 0, payments: createDefaultPayments(), activePaymentMethods: ["efectivo"] });
  },

  switchOrder: (index) => {
    set({ currentOrderIndex: index, payments: createDefaultPayments(), activePaymentMethods: ["efectivo"] });
  },

  addMedication: (med, quantity) => {
    const { orders, currentOrderIndex } = get();
    const order = orders[currentOrderIndex];
    if (!order) return { success: false, error: "No hay orden activa" };

    // El codigo entra por busqueda, agregado manual, escaner y presupuesto
    // hidratado: si llega con un espacio al inicio, el backend no encuentra la
    // fila de inventario y aborta la orden DESPUES de que la fiscal imprimio.
    // Se normaliza aca, en la unica puerta por la que pasan los cuatro.
    if (!hasUsableBarcode(med.barCode)) {
      return { success: false, error: "El producto no tiene un código de barra válido" };
    }
    const incoming = { ...med, barCode: normalizeBarcode(med.barCode) };

    const existingIdx = order.medications.findIndex((m) => m.barCode === incoming.barCode);
    let updatedMeds: Medication[];

    if (existingIdx >= 0) {
      const existing = order.medications[existingIdx];
      const newQty = existing.quantity + quantity;
      if (newQty > incoming.stock) {
        return { success: false, error: `Cantidad excede el stock disponible (${incoming.stock})` };
      }
      updatedMeds = order.medications.map((m, i) =>
        i === existingIdx ? { ...m, quantity: newQty } : m
      );
    } else {
      if (quantity > incoming.stock) {
        return { success: false, error: `Cantidad excede el stock disponible (${incoming.stock})` };
      }
      updatedMeds = [...order.medications, { ...incoming, quantity }];
    }

    const updatedOrders = orders.map((o, i) =>
      i === currentOrderIndex ? { ...o, medications: updatedMeds } : o
    );

    set({ orders: updatedOrders });
    return { success: true };
  },

  removeMedication: (index) => {
    set((s) => {
      const order = s.orders[s.currentOrderIndex];
      if (!order) return s;
      const updatedMeds = order.medications.filter((_, i) => i !== index);
      const updatedOrders = s.orders.map((o, i) =>
        i === s.currentOrderIndex ? { ...o, medications: updatedMeds } : o
      );
      return { orders: updatedOrders };
    });
  },

  updateQuantity: (index, quantity) => {
    const { orders, currentOrderIndex } = get();
    const order = orders[currentOrderIndex];
    if (!order) return { success: false, error: "No hay orden activa" };

    const med = order.medications[index];
    if (!med) return { success: false, error: "Medicamento no encontrado" };
    if (quantity > med.stock) {
      return { success: false, error: `Cantidad excede el stock disponible (${med.stock})` };
    }

    const updatedMeds = order.medications.map((m, i) =>
      i === index ? { ...m, quantity } : m
    );
    const updatedOrders = orders.map((o, i) =>
      i === currentOrderIndex ? { ...o, medications: updatedMeds } : o
    );

    set({ orders: updatedOrders });
    return { success: true };
  },

  setCustomerField: (field, value) => {
    set((s) => {
      const order = s.orders[s.currentOrderIndex];
      if (!order) return s;
      const updatedOrders = s.orders.map((o, i) =>
        i === s.currentOrderIndex
          ? { ...o, client: { ...o.client, [field]: value } }
          : o
      );
      return { orders: updatedOrders };
    });
  },

  setPaymentMethod: (method) => set({ selectedPaymentMethod: method }),

  togglePaymentMethod: (method) => {
    set((s) => {
      const alreadyActive = s.activePaymentMethods.includes(method);
      if (alreadyActive) {
        if (s.activePaymentMethods.length <= 1) return s;
        const updated = s.activePaymentMethods.filter((m) => m !== method);
        return {
          activePaymentMethods: updated,
          selectedPaymentMethod: updated[0],
        };
      } else {
        return {
          activePaymentMethods: [...s.activePaymentMethods, method],
          selectedPaymentMethod: method,
        };
      }
    });
  },

  setPayment: (payment) => {
    set((s) => ({
      payments: { ...s.payments, [payment.type]: payment },
    }));
  },

  autoDistributePayment: (total, rate) => {
    const { activePaymentMethods } = get();
    if (activePaymentMethods.length === 0) return;
    const share = total / activePaymentMethods.length;
    const newPayments = { ...get().payments };
    const effectiveRate = rate > 0 ? rate : useCurrencyStore.getState().getEffectiveRate();

    activePaymentMethods.forEach((method) => {
      const current = newPayments[method];
      if (method === "efectivo") {
        newPayments[method] = { ...current, amount: share * effectiveRate, change: Math.max(0, (share * effectiveRate) - (total * effectiveRate)) } as CashPayment;
      } else if (method === "dolares") {
        newPayments[method] = { ...current, amount: share, change: 0 } as DollarPayment;
      } else if (method === "tarjeta") {
        newPayments[method] = { ...current, amount: share * effectiveRate } as CardPayment;
      } else if (method === "pagomovil") {
        newPayments[method] = { ...current, amount: share * effectiveRate } as MobilePayment;
      } else if (method === "biopago") {
        newPayments[method] = { ...current, amount: share * effectiveRate } as BiopagoPayment;
      } else if (method === "cashea") {
        newPayments[method] = { ...current, amount: share * effectiveRate } as CasheaPayment;
      } else if (method === "divisa_electronica") {
        // USD electrónico: se distribuye en divisas, igual que `dolares`.
        newPayments[method] = { ...current, amount: share } as DivisaElectronicaPayment;
      }
    });
    set({ payments: newPayments });
  },

  getCurrentOrder: () => {
    return get().orders[get().currentOrderIndex];
  },

  getComputedTotals: () => {
    const order = get().orders[get().currentOrderIndex];
    if (!order) return { subtotal: 0, totalVat: 0, total: 0, totalBs: 0, itemCount: 0, exemptTotal: 0, taxableBase: 0, vatByRate: {}, exemptTotalBs: 0, taxableBaseBs: 0, vatByRateBs: {}, totalVatBs: 0 };

    const rate = useCurrencyStore.getState().getEffectiveRate();
    // Fuente unica: misma matematica que el servicio/impresora fiscal.
    // Los agregados en Bs son el canonico; el USD es presentacion derivada.
    const t = computeFiscalTotals(order.medications, rate);
    const usd = (bs: number) => toBs2(bs / rate);

    return {
      totalBs: t.totalBs,
      exemptTotalBs: t.exemptTotalBs,
      taxableBaseBs: t.taxableBaseBs,
      vatByRateBs: t.vatByRateBs,
      totalVatBs: t.totalVatBs,
      itemCount: t.itemCount,
      subtotal: usd(t.totalBs),
      totalVat: usd(t.totalVatBs),
      total: usd(t.totalBs),
      exemptTotal: usd(t.exemptTotalBs),
      taxableBase: usd(t.taxableBaseBs),
      vatByRate: Object.fromEntries(
        Object.entries(t.vatByRateBs).map(([vat, bs]) => [Number(vat), usd(bs)]),
      ),
    };
  },

  getPaymentsForInvoice: () => {
    const { activePaymentMethods, payments } = get();
    return activePaymentMethods
      .map((m) => payments[m])
      .filter((p) => p.amount > 0);
  },

  buildModelOrder: (profile, saleStatus: "Completed" | "Quoted" | "DeliveryNote" = "Completed") => {
    const order = get().orders[get().currentOrderIndex];
    if (!order || order.medications.length === 0) return null;

    const isQuote = saleStatus === "Quoted" || saleStatus === "DeliveryNote";

    const invoicePayments = isQuote
      ? []
      : get()
          .activePaymentMethods.map((m) => get().payments[m])
          .filter((p) => p.amount > 0);

    const backendPayments = invoicePayments.map((p: any) => {
      switch (p.type) {
        case "efectivo": return { method: "cash", currency: "VES", amount: p.amount };
        case "dolares":  return { method: "dollars", amount: p.amount };
        case "tarjeta":  return {
          method: "card",
          punto: p.punto || "",
          type: p.cardType || "",
          // Referencia general: si el pago se partio en operaciones, el detalle
          // viaja en `vouchers` y aca queda la primera para no perderla.
          reference: p.reference || p.vouchers?.[0]?.reference || "",
          amount: p.amount,
          bank_account_id: p.bankAccountId ?? undefined,
          ...(p.vouchers?.length ? { vouchers: p.vouchers } : {}),
        };
        case "pagomovil":return { method: "mobile", amount: p.amount, reference: p.reference || "", bank: p.bank || "", bank_account_id: p.bankAccountId ?? undefined };
        case "biopago":  return { method: "biopago", amount: p.amount, reference: p.reference || "", bank: p.bank || "" };
        case "cashea":   return { method: "cashea", amount: p.amount, bank_account_id: p.bankAccountId ?? undefined };
        case "credito":  return { method: "credit", amount: p.amount };
        case "divisa_electronica": return { method: "divisaElectronica", amount: p.amount, bank_account_id: p.bankAccountId ?? undefined };
        default:         return { method: "cash", currency: "VES", amount: p.amount };
      }
    });

    const rate = useCurrencyStore.getState().getEffectiveRate();
    const rateSource = useCurrencyStore.getState().rateSource;
    const subtotal = order.medications.reduce((s, m) => s + m.price * m.quantity, 0);
    const r2 = (n: number) => Math.round(n * 100) / 100;

    // IGTF: 3% sobre pagos en divisas, doble redondeo (igual que backend build_formas_pago_and_igtf)
    const usdPayment = invoicePayments.filter(
      (p: any) => p.type === "dolares" || p.type === "divisa_electronica" || (p.type === "efectivo" && p.currency === "USD")
    );
    const usdTotal = usdPayment.reduce((s: number, p: any) => s + p.amount, 0);
    // El IGTF grava el pago en divisas de la venta, no el billete entregado:
    // pagar 5 USD por algo de 2,65 no genera 3% sobre 5. Se topa contra el valor
    // de la venta. Antes el cajon se quedaba con la diferencia sin respaldo.
    const ventaEnUsd = subtotal; // price y quantity ya estan en USD
    const baseIgtfUsd = Math.min(usdTotal, ventaEnUsd);
    const igtfUsd = r2(baseIgtfUsd * 0.03);
    const igtfVes = baseIgtfUsd > 0 ? r2(igtfUsd * rate) : 0;
    const totalConIgtfVes = r2(subtotal * rate + igtfVes);

    const totalPaidIn = invoicePayments.reduce((s, p) => {
      if (p.type === "dolares" || p.type === "divisa_electronica") return s + p.amount * rate;
      return s + p.amount;
    }, 0);

    // Ajustar pagos para que la suma coincida con el total de la orden.
    // El exceso se registra como cambio (totalChangeOut) sin ir a TFHKA.
    let totalChangeOut = 0;
    let finalPayments = backendPayments;
    const excesso = totalPaidIn - totalConIgtfVes;
    if (excesso > rate * 0.01) {
      for (let i = backendPayments.length - 1; i >= 0; i--) {
        const p = backendPayments[i];
        if (p.method !== "dollars" && p.currency !== "USD") {
          const reduced = r2(p.amount - excesso);
          if (reduced >= 0) {
            finalPayments = backendPayments.map((bp, idx) =>
              idx === i ? { ...bp, amount: reduced } : bp
            );
            totalChangeOut = excesso;
            break;
          }
        }
      }
      // VES insuficiente → reducir último pago USD
      if (totalChangeOut === 0) {
        for (let i = backendPayments.length - 1; i >= 0; i--) {
          const p = backendPayments[i];
          if (p.method === "dollars" || p.currency === "USD") {
            const reducedUsd = r2(p.amount - excesso / rate);
            if (reducedUsd >= 0) {
              finalPayments = backendPayments.map((bp, idx) =>
                idx === i ? { ...bp, amount: reducedUsd } : bp
              );
              totalChangeOut = excesso;
              break;
            }
          }
        }
      }
    }

    const rif = (profile as any)?.rif || (profile as any)?.rifPharmacy || "J-00000000-0";

    return {
      date: new Date().toISOString(),
      id: order.id,
      nameGroup: (profile as any)?.name_group || "",
      idAgent: (profile as any)?.id_agent || (profile as any)?.agentId || "",
      nameAgent: profile?.name || "",
      idPharmacy: (profile as any)?.pharmacyId || "",
      idGroup: (profile as any)?.id_group || "",
      pharmacy: (profile as any)?.pharmacyName || "",
      medications: order.medications.map((m) => ({
        brand: m.brand || "",
        activeIngredient: m.activeIngredient || "",
        dosage: m.dosage || "",
        tablets: m.tablets || "",
        barCode: normalizeBarcode(m.barCode),
        name: m.name,
        image: m.image || "",
        category: m.category || "",
        subcategory: m.subcategory || "",
        price: m.price,
        quantity: m.quantity,
        stock: m.stock,
        description: m.description || "",
        controlled: m.controlled || false,
        vat: m.vat || 0,
        antibiotic: m.antibiotic || false,
        minimum: m.minimum || 0,
        discount: m.discount,
      })),
      totalreal: subtotal,
      totalsystem: subtotal,
      rate,
      // Marca para el camino offline: una tasa puesta a mano por el cajero manda
      // sobre la congelada al abrir turno (si no, el ticket cobrado y la orden
      // registrada quedarian con tasas distintas).
      ...(rateSource === "manual" ? { rateManual: true } : {}),
      payments: finalPayments,
      changes: [],
      totalPaidIn,
      totalChangeOut,
      rifEmisor: rif,
      client: {
        id: order.client?.id || "",
        documento: order.client?.documento || "V-00000000",
        name: order.client?.name || "Cliente General",
        email: order.client?.email || "",
        direccion: order.client?.direccion || "",
        phone: order.client?.phone || "0000000000",
        retencion: (() => { const v = parseFloat((order.client as any)?.retencion); return v > 0 ? v : null; })(),
        tipo_documento: (order.client?.documento?.match(/^[A-Za-z]/)?.[0]?.toUpperCase()) || "V",
      },
      facturacion: null,
      notaCredito: null,
      numeroControlInterno: null,
      serieFiscal: null,
      gender: order.gender || "Male",
      saleStatus,
      isControlled: order.isControlled || false,
      saleType: "Local",
      address: order.address || "",
      observation: order.observation || null,
      delivery: null,
    };
  },

  resetPayments: () => {
    set({ payments: createDefaultPayments() });
  },

  clearCurrentOrder: () =>
    set((s) => {
      const updated = s.orders.map((o, i) =>
        i === s.currentOrderIndex ? createEmptyOrder(s.bolsaEmpaque) : o
      );
      return { orders: updated, payments: createDefaultPayments(), activePaymentMethods: ["efectivo"] };
    }),

  hydrateFromQuote: (quote) => {
    const { orders, currentOrderIndex } = get();
    const order = orders[currentOrderIndex];
    if (!order) return;

    const medications: Medication[] = (quote.medications ?? []).map((item) => ({
      brand: item.brand ?? "",
      activeIngredient: item.activeIngredient ?? "",
      dosage: item.dosage ?? "",
      tablets: item.tablets ?? "",
      barCode: normalizeBarcode(item.barCode),
      name: item.name ?? "",
      image: item.image ?? "",
      category: item.category ?? "",
      subcategory: item.subcategory ?? "",
      price: Number(item.price ?? 0),
      quantity: Number(item.quantity ?? 1),
      stock: Number(item.stock ?? 0),
      description: item.description ?? "",
      controlled: Boolean(item.controlled ?? false),
      vat: item.vat != null ? Number(item.vat) : 0,
      antibiotic: Boolean(item.antibiotic ?? false),
      minimum: Number(item.minimum ?? 0),
      discount: item.discount != null ? Number(item.discount) : undefined,
    }));

    const client = {
      id: String(quote.client?.id ?? ""),
      documento: quote.client?.documento ?? "",
      name: quote.client?.name ?? "Cliente General",
      email: quote.client?.email ?? "",
      direccion: quote.client?.direccion ?? "",
      phone: quote.client?.phone ?? "",
      tipo_documento: quote.client?.tipo_documento ?? "",
      retencion: quote.client?.retencion != null ? String(quote.client.retencion) : undefined,
    };

    const updatedOrder: Order = {
      ...order,
      medications,
      client,
      rate: Number(quote.rate ?? 1),
      idPharmacy: String(quote.idPharmacy ?? ""),
      pharmacy: String(quote.pharmacy ?? ""),
      // Venta normal, nunca Quoted: la cotización ya se consumió en backend.
      saleStatus: "Pending",
    };

    const updatedOrders = orders.map((o, i) => (i === currentOrderIndex ? updatedOrder : o));

    set({
      orders: updatedOrders,
      payments: createDefaultPayments(),
      activePaymentMethods: ["efectivo"],
    });
  },
}));