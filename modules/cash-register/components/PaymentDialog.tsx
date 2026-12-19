"use client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { HiX } from "react-icons/hi";
import { useCurrentOrderStore } from "@/modules/cash-register/store/current-order.store";
import { useCashierWorkflowStore } from "@/modules/cash-register/store/cashier-workflow.store";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { resolveModoFacturacion } from "@/modules/auth/api/auth.services";
import { useProductsStore } from "@/modules/products/store/products.store";
import { customerService, esRif } from "@/modules/customers/api/customer.service";
import api from "@/modules/core/api/client";
import { prepairPrinter } from "@/modules/cash-register/lib/pos80-print";
import { useChannelStatus } from "@/modules/cash-register/hooks/useChannelStatus";
import { detectBillingModeDrift } from "@/modules/cash-register/lib/billing-mode-drift";
import type { SaleGateInfo } from "@/modules/cash-register/lib/sale-gate";
import { resolveTerminalChannel } from "@/modules/cash-register/lib/channel-detect";
import { generateQuotePdf, type QuoteDocument } from "@/modules/cash-register/lib/quote-pdf";
import { quoteBlockReasonForCart } from "@/modules/cash-register/lib/local-sale-persist";
import { CasheaAmountField } from "./CasheaAmountField";
import type {
  PaymentMethod,
  CashPayment,
  DollarPayment,
  CardPayment,
  CardVoucher,
  MobilePayment,
  BiopagoPayment,
  CasheaPayment,
  CreditPayment,
  DivisaElectronicaPayment,
  CashierBankAccount,
} from "@/modules/cash-register/types/cashier.types";

type ManualChangeType = "efectivoVes" | "efectivoUsd" | "movil" | "credito";

interface ManualChangeEntry {
  tipo: ManualChangeType;
  amount: number;
  bank: string;
  reference: string;
}

const PAYMENT_ICONS: Record<PaymentMethod, string> = {
  efectivo: "\u{1F4B0}",
  dolares: "$",
  tarjeta: "\u{1F4B3}",
  pagomovil: "\u{1F4F1}",
  biopago: "\u{1F535}",
  cashea: "\u{1F7E2}",
  credito: "\u{1F4D6}",
  divisa_electronica: "\u{1F3E6}",
};

// Etiqueta visible del método; divisa_electronica tiene nombre propio (no "Divisa_electronica").
const methodDisplayLabel = (method: PaymentMethod): string =>
  method === "divisa_electronica"
    ? "Divisa Electrónica"
    : method === "credito"
      ? "Crédito de negocio"
      : method.charAt(0).toUpperCase() + method.slice(1);

const VENEZUELAN_BANKS = [
  "Banco de Venezuela", "Mercantil", "Provincial", "Banesco", "BOD",
  "Exterior", "Nacional de Crédito", "Del Tesoro", "Caroní", "Activo",
  // Faltaban en el selector de Biopago (agregados 2026-12-10).
  "Sistema Patria", "Bancamiga", "Banplus", "Bicentenario (BDT)", "BANFANB",
  "Bancaribe", "Banco Fondo Común", "Venezolano de Crédito", "Banco Plaza",
  "Del Sur", "Bancrecer", "100% Banco", "N58",
];

const CARD_TYPES = ["Débito", "Crédito"];

// Redondea a 2 decimales
const r2 = (n: number) => Math.round(n * 100) / 100;

const formatUsd = (n: number) => `$ ${r2(n).toFixed(2)}`;
const formatBs = (bs: number) => `Bs ${r2(bs).toFixed(2)}`;

// "V12345678" -> "V-12345678". Si ya trae guion u otro formato, se deja igual.
const formatDocumento = (doc: string): string => {
  const m = doc.match(/^([A-Za-z])(\d+)$/);
  return m ? `${m[1]}-${m[2]}` : doc;
};

export default function PaymentDialog({
  onClose,
  onComplete,
}: {
  onClose: () => void;
  onComplete: () => void;
}) {
  const {
    getComputedTotals,
    activePaymentMethods,
    togglePaymentMethod,
    payments,
    setPayment,
  } = useCurrentOrderStore();
  const { registerSale, saveQuote, saveDeliveryNote, activeSession, errorMessage, setError, fiscalIssued } = useCashierWorkflowStore();

  // Canal de ESTA terminal, vigilado mientras el dialogo esta abierto: el
  // operador ve con que va a emitir antes de cobrar. La decision final la vuelve
  // a tomar `registerSale` con lectura fresca (Spec S5); esto es anticipacion,
  // no la fuente de verdad.
  const { decision: terminalChannel, isStale: channelIsStale } = useChannelStatus();


  const { isDollar, getEffectiveRate } = useCurrencyStore();
  const { profile } = useAuthStore();
  // Facturacion digital: el comprobante lo emite el backend, no una impresora.
  // El canal de papel no aplica y no puede anunciarse como un problema.
  const usesDigitalBilling = Boolean((profile as any)?.usesDigitalBilling);
  // Modo `simple` (`odd/tasks/modo-facturacion-simple.md`, S3): la farmacia no
  // emite comprobante fiscal ni papel, asi que tampoco hay canal que resolver ni
  // cartel de canal que mostrar. El modo manda sobre la deteccion de la terminal.
  const modoFacturacion = resolveModoFacturacion(profile);
  // POS 80 tampoco emite comprobante local: su papel lo imprime la caja como
  // ticket no fiscal, no la máquina.
  const emitsLocalReceipt =
    !usesDigitalBilling && modoFacturacion !== "simple" && modoFacturacion !== "pos80";
  const currentClient = useCurrentOrderStore((s) => s.orders[s.currentOrderIndex]?.client);
  const currentOrder = useCurrentOrderStore((s) => s.orders[s.currentOrderIndex]);

  // El comprobante fiscal esta atado al carrito que lo emitio: mientras ese
  // carrito siga en pantalla, cobrar de nuevo reusa el COO en vez de emitir otro,
  // y guardar el presupuesto queda bloqueado.
  const quoteBlocked = quoteBlockReasonForCart(
    currentOrder?.id ? fiscalIssued[String(currentOrder.id)] : undefined,
    currentOrder,
  );
  const [isProcessing, setIsProcessing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [gatePrompt, setGatePrompt] = useState<SaleGateInfo | null>(null);
  const [gatePin, setGatePin] = useState("");
  const [gateError, setGateError] = useState<string | null>(null);
  const [manualChanges, setManualChanges] = useState<ManualChangeEntry[]>([]);
  const [noFiscalOutcome, setNoFiscalOutcome] = useState(false);
  const [noFiscalPrintError, setNoFiscalPrintError] = useState<string | null>(null);
  const [quoteNumber, setQuoteNumber] = useState<string | null>(null);
  const [bancoAccounts, setBancoAccounts] = useState<CashierBankAccount[]>([]);
  const [divisaElectronicaAccounts, setDivisaElectronicaAccounts] = useState<CashierBankAccount[]>([]);

  // Carga las cuentas "banco" de la farmacia para elegir destino en pagomovil/tarjeta.
  useEffect(() => {
    const pharmacyId = (profile as any)?.pharmacyId;
    if (!pharmacyId) return;
    (async () => {
      try {
        const res = await api.get("/admin/bank-accounts", {
          params: { pharmacy_id: pharmacyId },
        });
        const rows = res.data?.data?.items ?? res.data?.items ?? [];
        const all = rows as CashierBankAccount[];
        setBancoAccounts(all.filter((a) => a.tipo === "banco" && a.activa));
        setDivisaElectronicaAccounts(all.filter((a) => a.tipo === "divisa_electronica" && a.activa));
      } catch {
        setBancoAccounts([]);
        setDivisaElectronicaAccounts([]);
      }
    })();
  }, [profile]);

  const totals = getComputedTotals();
  const rate = getEffectiveRate();

  const formatPrice = (amountInUsd: number) => {
    if (isDollar) return `$ ${r2(amountInUsd).toFixed(2)}`;
    return `Bs ${r2(amountInUsd * rate).toFixed(2)}`;
  };

  const totalVes = totals.totalBs;

  // IGTF: 3% sobre pagos en divisas (USD), doble redondeo igual que backend
  const usdPayments = activePaymentMethods
    .filter((m) => m === "dolares" || m === "divisa_electronica" || (m === "efectivo" && (payments[m] as any)?.currency === "USD"))
    .map((m) => payments[m]?.amount || 0);
  const usdTotal = usdPayments.reduce((s, a) => s + a, 0);
  // El IGTF grava el pago en divisas de la VENTA, no el billete que el cliente
  // entrega: si paga 5 USD por algo de 2,65, el 3% es sobre 2,65. Antes se
  // calculaba sobre lo entregado y el cajon se quedaba con la diferencia.
  const ventaEnUsd = rate > 0 ? totalVes / rate : 0;
  const baseIgtfUsd = Math.min(usdTotal, ventaEnUsd);
  const igtfUsd = r2(baseIgtfUsd * 0.03);
  const igtfVes = baseIgtfUsd > 0 ? r2(igtfUsd * rate) : 0;
  const totalConIgtfVes = r2(totalVes + igtfVes);

  const updatePayment = (method: PaymentMethod, partial: Record<string, any>) => {
    const base = payments[method];
    setPayment({ ...base, ...partial } as any);
  };

  // Tarjeta partida en varias operaciones de punto. La suma de las operaciones
  // MANDA sobre el monto: `amount` se recalcula en cada edicion para que nunca
  // queden incoherentes (es el total que entra al banco).
  const cardPayment = payments.tarjeta as CardPayment;
  const cardVouchers = cardPayment.vouchers ?? [];
  const cardVouchersTotal = r2(cardVouchers.reduce((s, v) => s + (v.amount || 0), 0));
  const setCardVouchers = (next: CardVoucher[]) => {
    if (next.length === 0) {
      updatePayment("tarjeta", { vouchers: undefined });
      return;
    }
    updatePayment("tarjeta", {
      vouchers: next,
      amount: r2(next.reduce((s, v) => s + (v.amount || 0), 0)),
    });
  };

  // Divisa electrónica: la caja divisa (tipo = "divisa_electronica") se autoselecciona.
  // El cajero no elige destino de forma manual: se presume esa única cuenta activa.
  useEffect(() => {
    if (!activePaymentMethods.includes("divisa_electronica")) return;
    const account = divisaElectronicaAccounts[0];
    if (!account) return;
    const p = payments.divisa_electronica as DivisaElectronicaPayment;
    if (!p.bankAccountId) {
      setPayment({ ...p, bankAccountId: account.id } as DivisaElectronicaPayment);
    }
  }, [activePaymentMethods, divisaElectronicaAccounts, payments.divisa_electronica]);

  const totalPaid = activePaymentMethods.reduce((sum, method) => {
    const p = payments[method];
    if (method === "dolares" || method === "divisa_electronica") return sum + (p.amount || 0) * rate;
    return sum + (p.amount || 0);
  }, 0);

  const remaining = Math.max(0, r2(totalConIgtfVes - totalPaid));

  // Monto que debe llenar el botón "Total" de cada método para que el pendiente quede en 0,
  // considerando lo ya pagado en otros métodos y el IGTF (3% que el propio USD genera).
  const fillAmountFor = (method: PaymentMethod): number => {
    const safeRate = rate > 0 ? rate : 300;
    const ownVes = method === "dolares" || method === "divisa_electronica"
      ? (payments[method].amount || 0) * rate
      : (payments[method].amount || 0);
    const othersVes = totalPaid - ownVes;

    if (method === "dolares" || method === "divisa_electronica") {
      return r2(Math.max(0, r2(totalVes - othersVes)) / (safeRate * 0.97));
    }
    return r2(Math.max(0, r2(totalConIgtfVes - othersVes)));
  };
  const exceso = totalPaid > totalConIgtfVes ? r2(totalPaid - totalConIgtfVes) : 0;
  const VES_TOLERANCE = rate * 0.01;

  const totalCambioAsignado = manualChanges.reduce((sum, entry) => {
    if (entry.tipo === "efectivoVes") return sum + entry.amount;
    if (entry.tipo === "efectivoUsd") return sum + entry.amount * rate;
    if (entry.tipo === "movil") return sum + entry.amount * rate;
    if (entry.tipo === "credito") return sum + entry.amount * rate;
    return sum;
  }, 0);

  const cambioPendiente = r2(exceso - totalCambioAsignado);

  const hasInvalidActiveMethod = activePaymentMethods.some((method) => {
    const p = payments[method];
    if (!p || p.amount <= 0) return true;
    if (method === "tarjeta") {
      const card = p as CardPayment;
      if (!card.cardType || !card.bankAccountId) return true;
    }
    if (method === "pagomovil") {
      const mobile = p as MobilePayment;
      if (!mobile.reference.trim() || !mobile.bankAccountId) return true;
    }
    if (method === "cashea") {
      const cashea = p as CasheaPayment;
      if (!cashea.bankAccountId) return true;
    }
    if (method === "biopago") {
      const biopago = p as BiopagoPayment;
      if (!biopago.bank) return true;
    }
    return false;
  });

  const addManualChange = () => {
    setManualChanges((prev) => [
      ...prev,
      { tipo: "efectivoVes", amount: 0, bank: "", reference: "" },
    ]);
  };

  const updateManualChange = (index: number, partial: Partial<ManualChangeEntry>) => {
    setManualChanges((prev) =>
      prev.map((entry, i) => {
        if (i !== index) return entry;
        const updated = { ...entry, ...partial };
        const otherTotal = prev.reduce((sum, e, idx) => {
          if (idx === index) return sum;
          if (e.tipo === "efectivoVes") return sum + e.amount;
          if (e.tipo === "efectivoUsd") return sum + e.amount * rate;
          if (e.tipo === "movil") return sum + e.amount * rate;
          if (e.tipo === "credito") return sum + e.amount * rate;
          return sum;
        }, 0);
        const maxForThis = Math.max(0, r2(exceso - otherTotal));
        let maxInUnit = maxForThis;
        if (updated.tipo === "efectivoUsd" || updated.tipo === "movil" || updated.tipo === "credito") {
          maxInUnit = r2(maxForThis / (rate || 300));
        }
        if (updated.amount > maxInUnit) updated.amount = r2(maxInUnit);
        return updated;
      })
    );
  };

  const removeManualChange = (index: number) => {
    setManualChanges((prev) => prev.filter((_, i) => i !== index));
  };

  const validatePayments = (): string | null => {
    if (activePaymentMethods.length === 0) return "Seleccione al menos un método de pago.";

    for (const method of activePaymentMethods) {
      const p = payments[method];
      if (!p || p.amount <= 0) return `Ingrese un monto mayor a 0 para ${method}.`;

      if (method === "tarjeta") {
        const card = p as CardPayment;
        if (!card.cardType) return "Seleccione el tipo de tarjeta.";
        if (!card.bankAccountId) return "Seleccione la cuenta destino de la tarjeta.";
      }
      if (method === "pagomovil") {
        const mobile = p as MobilePayment;
        if (!mobile.reference.trim()) return "Falta la referencia del pago móvil.";
        if (!mobile.bankAccountId) return "Seleccione la cuenta destino del pago móvil.";
      }
      if (method === "cashea") {
        const cashea = p as CasheaPayment;
        if (!cashea.bankAccountId) return "Seleccione la cuenta destino del cashea.";
      }
      if (method === "biopago") {
        const biopago = p as BiopagoPayment;
        if (!biopago.bank) return "Seleccione el banco para el biopago.";
      }
    }

    if (exceso > VES_TOLERANCE) {
      if (manualChanges.length === 0) return "Debe asignar el cambio manualmente.";

      for (const entry of manualChanges) {
        if (entry.amount <= 0) return "Cada cambio manual debe tener un monto > 0.";
        if (entry.tipo === "movil") {
          if (!entry.bank.trim()) return "Seleccione el banco para el cambio móvil.";
          if (!entry.reference.trim()) return "Falta la referencia del cambio móvil.";
        }
      }

      if (Math.abs(cambioPendiente) > VES_TOLERANCE) {
        const msg = cambioPendiente > 0
          ? `Falta asignar ${formatPrice(cambioPendiente / rate)} de cambio.`
          : `Sobran ${formatPrice(Math.abs(cambioPendiente) / rate)} en el cambio.`;
        return msg;
      }
    }

    return null;
  };

  const handlePaymentSubmit = async (retry?: { confirmStockZero?: boolean; pin?: string }) => {
    setLocalError(null);
    setError(null);
    setGatePrompt(null);
    setGateError(null);

    if (!activeSession) {
      setLocalError("No hay sesión de caja activa.");
      return;
    }
    if (activeSession.approvalStatus !== "approved") {
      setLocalError(
        activeSession.approvalStatus === "pending"
          ? "La apertura de caja aún no fue aprobada."
          : "La sesión de caja no está aprobada."
      );
      return;
    }
    if (remaining > VES_TOLERANCE) {
      setLocalError(`Falta cubrir ${formatPrice(remaining / rate)}`);
      return;
    }

    const paymentError = validatePayments();
    if (paymentError) {
      setLocalError(paymentError);
      return;
    }

    setIsProcessing(true);
    try {
      // El canal se DETECTA, no se configura: WebUSB solo se toca si esta
      // terminal emite por la POS80. Con el servicio fiscal vivo el comprobante
      // sale por la maquina fiscal y no hay nada que preparar por USB.
      //
      // Se resuelve en el mismo gesto del click: WebUSB exige activacion
      // transitoria para pedir la impresora, y se pierde tras los awaits del
      // flujo fiscal.
      // Solo interesa el canal para preparar WebUSB; la maquina la juzga la
      // factura. En facturacion digital y en modo simple no se toca WebUSB: no
      // hay papel local.
      if (emitsLocalReceipt) {
        const terminalChannel = await resolveTerminalChannel({ probeMachine: false });
        if (terminalChannel.channel === "pos80") {
          await prepairPrinter();
        }
      }
      const order = useCurrentOrderStore.getState().getCurrentOrder();
      const clientData = order?.client;
      const isFound = (clientData as any)?.found === "true";

      if (!isFound && clientData?.documento) {
        try {
          await customerService.create({
            documento: clientData.documento,
            name: clientData.name || "Cliente General",
            email: clientData.email || "",
            phone: clientData.phone || "",
            direccion: clientData.direccion || "",
            retencion: clientData.retencion || "0",
            tipo_documento: (clientData as any)?.tipo_documento || "V",
          });
        } catch { /* no detener venta */ }
      }

      console.log("📤 [PaymentDialog] Enviando orden...");

      // El modo manda sobre el modulo heredado: una farmacia en POS 80 factura en el
      // mostrador con su impresora no fiscal, aunque siga teniendo el modulo digital
      // activo. Con `usesDigitalBilling` solo, la venta se iba por el camino digital:
      // el backend numeraba `POS80-<n>` pero nunca salia papel, y la caja reportaba
      // exito. El cliente se iba sin comprobante.
      const result = await registerSale(
        (profile as any)?.usesDigitalBilling && modoFacturacion !== "pos80"
          ? "digital"
          : "local",
        retry
      );

      if (!result) {
        const gate = useCashierWorkflowStore.getState().pendingSaleGate;
        if (gate !== null) {
          if (gate.requiresConfirmation || gate.requiresSupervisorPin) {
            setGatePrompt(gate);
            setGatePin("");
            setGateError(null);
            return;
          }
          if (retry?.pin !== undefined && (gate.code === "PIN_INVALID" || gate.code === "PIN_REQUIRED")) {
            setGatePrompt({ ...gate, requiresSupervisorPin: true });
            setGatePin("");
            setGateError(gate.message);
            return;
          }
        }
        throw new Error(
          useCashierWorkflowStore.getState().errorMessage ||
            errorMessage ||
            "No se pudo procesar la venta"
        );
      }

      if (result.facturacion?.success) {
        console.log("✅ Factura fiscal:", result.facturacion.numeroControl);
      }

      // La sesión puede traer una foto vieja del modo. Si el backend emitió
      // `SIMPLE-`, la farmacia está en modo simple aunque el login dijera otra
      // cosa: se adopta en el acto para no imprimir un comprobante fiscal que el
      // backend no va a registrar en las ventas siguientes.
      if (detectBillingModeDrift(modoFacturacion, result.facturacion?.numeroControl)) {
        const actual = useAuthStore.getState().profile;
        if (actual) {
          useAuthStore.setState({
            profile: { ...actual, modoFacturacion: "simple", usesDigitalBilling: false },
          });
        }
        console.warn(
          "[PaymentDialog] El backend emitió un comprobante no fiscal (SIMPLE-): " +
            "esta farmacia está en modo simple. La sesión se actualizó.",
        );
      }

      const soldMeds = order?.medications ?? [];
      if (soldMeds.length > 0) {
        useProductsStore.getState().decrementStock(
          soldMeds.map((med) => ({ barCode: med.barCode, quantity: med.quantity }))
        );
      }
      useCurrentOrderStore.getState().clearCurrentOrder();

      if (result.fiscalFallback) {
        setNoFiscalPrintError(result.printError ?? null);
        setNoFiscalOutcome(true);
        return;
      }

      onComplete();
    } catch (error: any) {
      const mensajeBackend =
        error.response?.data?.message ||
        error.response?.data?.error ||
        error.message ||
        "Error al emitir factura";

      setLocalError(mensajeBackend);
      setError(mensajeBackend);
    } finally {
      setIsProcessing(false);
    }
  };

  // Guardar presupuesto: sin fiscal, sin printer, sin stock, sin crear cliente.
  const handleSaveQuote = async () => {
    setLocalError(null);
    setError(null);
    if (!activeSession) {
      setLocalError("No hay sesión de caja activa.");
      return;
    }
    if (totals.itemCount === 0) {
      setLocalError("No hay productos en la orden.");
      return;
    }

    setIsProcessing(true);
    try {
      const result = await saveQuote();
      if (!result || !result.quoteNumber) {
        throw new Error("No se pudo guardar la cotización");
      }

      const profileData = useAuthStore.getState().profile;
      const doc: QuoteDocument = {
        header: {
          name: String(profileData?.pharmacyName || profileData?.name_group || profileData?.name || ""),
          rif: String(profileData?.rif || ""),
          address: String(profileData?.pharmacyAddress || ""),
          phone: String(profileData?.pharmacyPhone || ""),
        },
        client: {
          name: String(result.order.client?.name || "Cliente General"),
          documento: String(result.order.client?.documento || ""),
          direccion: String(result.order.client?.direccion || ""),
          phone: String(result.order.client?.phone || ""),
        },
        items: (result.order.medications ?? []).map((m: any) => ({
          name: String(m.name || ""),
          quantity: Number(m.quantity) || 0,
          price: Number(m.price) || 0,
          vat: Number(m.vat) || 0,
        })),
        rate: Number(result.order.rate) || rate,
        quoteNumber: result.quoteNumber,
        date: new Date().toISOString(),
      };

      await generateQuotePdf(doc);
      setQuoteNumber(result.quoteNumber);
    } catch (error: any) {
      const mensaje =
        error?.response?.data?.error ||
        error?.response?.data?.message ||
        error?.message ||
        "Error al guardar la cotización";
      setLocalError(mensaje);
      setError(mensaje);
    } finally {
      setIsProcessing(false);
    }
  };

  // Guardar nota de entrega: sin fiscal, sin printer, sin stock, sin PDF. Igual
  // que el presupuesto, pero guarda saleStatus=DeliveryNote.
  const handleSaveDeliveryNote = async () => {
    setLocalError(null);
    setError(null);
    if (!activeSession) {
      setLocalError("No hay sesión de caja activa.");
      return;
    }
    if (totals.itemCount === 0) {
      setLocalError("No hay productos en la orden.");
      return;
    }

    setIsProcessing(true);
    try {
      const result = await saveDeliveryNote();
      if (!result || !result.quoteNumber) {
        throw new Error("No se pudo guardar la nota de entrega");
      }
      setQuoteNumber(result.quoteNumber);
    } catch (error: any) {
      const mensaje =
        error?.response?.data?.error ||
        error?.response?.data?.message ||
        error?.message ||
        "Error al guardar la nota de entrega";
      setLocalError(mensaje);
      setError(mensaje);
    } finally {
      setIsProcessing(false);
    }
  };

  // Labels and gating of the confirm/document actions live here so the desktop
  // footer and the phone footer cannot drift apart (spec S4).
  const confirmDisabled =
    isProcessing ||
    !activeSession ||
    activeSession.approvalStatus !== "approved" ||
    remaining > VES_TOLERANCE ||
    hasInvalidActiveMethod ||
    (exceso > VES_TOLERANCE && Math.abs(cambioPendiente) > VES_TOLERANCE);

  const confirmLabel = isProcessing
    ? "Procesando..."
    : !activeSession
      ? "Sin sesión activa"
      : activeSession.approvalStatus !== "approved"
        ? "Sesión no aprobada"
        : remaining > VES_TOLERANCE
          ? `Falta ${formatPrice(remaining / rate)}`
          : hasInvalidActiveMethod
            ? "Complete los métodos de pago"
            : exceso > VES_TOLERANCE && Math.abs(cambioPendiente) > VES_TOLERANCE
              ? "Asigne el cambio"
              : "Cobrar e Imprimir";

  const quoteDisabled =
    isProcessing || !activeSession || totals.itemCount === 0 || Boolean(quoteBlocked);
  const quoteLabel = quoteBlocked
    ? "Factura ya emitida"
    : isProcessing
      ? "Guardando..."
      : "Guardar presupuesto";
  const deliveryNoteDisabled = isProcessing || !activeSession || totals.itemCount === 0;

  return (
    <>
    {createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/30 backdrop-blur-md sm:items-center">
      {/* Phone: the checkout takes the whole screen, with a scrollable body and a
          fixed footer that carries the total and the confirm action (S6, S8).
          From `sm` up it is the same centered panel as before (S4). */}
      <div className="bg-white shadow-2xl w-full h-[100dvh] flex flex-col text-slate-800 sm:h-auto sm:max-h-[90vh] sm:max-w-4xl sm:mx-4 sm:rounded-[40px]">
        <div className="flex items-center justify-between px-4 pb-3 pt-4 sm:p-6 sm:pb-3 flex-shrink-0">
          <h2 className="text-xl font-black text-slate-800">Procesar Pago</h2>
          <button
            onClick={onClose}
            aria-label="Cerrar"
            className="p-2 hover:bg-slate-100 rounded-xl transition-colors max-sm:flex max-sm:min-h-11 max-sm:min-w-11 max-sm:items-center max-sm:justify-center"
          >
            <HiX size={20} />
          </button>
        </div>

        {(currentClient?.name || currentClient?.documento) && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="flex items-center justify-between gap-3 px-4 py-3 bg-blue-50 border border-blue-200 rounded-2xl">
              <div className="min-w-0">
                <p className="text-[10px] font-black text-blue-400 uppercase tracking-wider">Cliente</p>
                <p className="text-sm font-black text-slate-800 truncate">{currentClient.name || "Cliente General"}</p>
              </div>
              <div className="text-right flex-shrink-0">
                <p className="text-[10px] font-black text-blue-400 uppercase tracking-wider">Tasa</p>
                <p className="text-sm font-black font-mono text-blue-700">{formatBs(rate)}</p>
              </div>
              <div className="text-right flex-shrink-0">
                <p className="text-[10px] font-black text-blue-400 uppercase tracking-wider">
                  {esRif(currentClient.tipo_documento, currentClient.documento) ? "RIF" : "Cédula"}
                </p>
                <p className="text-sm font-black font-mono text-blue-700">{currentClient.documento ? formatDocumento(currentClient.documento) : "—"}</p>
              </div>
            </div>
          </div>
        )}

        {(localError || errorMessage) && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-sm font-medium">
              {localError || errorMessage}
            </div>
          </div>
        )}

        {/* Canal de la terminal. Es informativo, y solo aplica a las cajas que
            emiten papel: con facturacion digital el comprobante lo emite el
            backend, y en modo simple no hay comprobante fiscal, asi que anunciar
            "la POS80 no está emparejada" seria un error. */}
        {emitsLocalReceipt && (!terminalChannel || channelIsStale) && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl text-sm font-medium">
              Verificando el servicio fiscal…
            </div>
          </div>
        )}
        {emitsLocalReceipt && terminalChannel && !channelIsStale && terminalChannel.channel === "pos80" && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl text-sm font-medium">
              {terminalChannel.reason}
            </div>
          </div>
        )}
        {emitsLocalReceipt && terminalChannel && !channelIsStale && terminalChannel.channel === "fiscal" && !terminalChannel.ready && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-sm font-medium">
              {terminalChannel.reason}
            </div>
          </div>
        )}

        {quoteBlocked && (          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl text-sm font-medium">
              {quoteBlocked}
            </div>
          </div>
        )}

        {quoteNumber && (
          <div className="px-6 pb-3 flex-shrink-0">
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl text-sm font-medium flex items-center justify-between gap-3">
              <span>
                Presupuesto guardado: <strong className="font-mono">{quoteNumber}</strong>
              </span>
              <button
                onClick={onClose}
                className="px-3 py-1 bg-emerald-600 text-white rounded-lg text-xs font-black hover:bg-emerald-700 transition-all"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}

        <div className="px-4 flex-1 max-lg:overflow-x-hidden overflow-y-auto max-lg:overscroll-contain sm:px-6">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 pb-6">
            <div className="lg:col-span-2 space-y-5">
              <p className="text-xs font-black text-slate-500 uppercase tracking-wider">
                Métodos de Pago
              </p>
              <div className="flex gap-2 flex-wrap">
                {(Object.keys(PAYMENT_ICONS) as PaymentMethod[]).map((method) => (
                  <label
                    key={method}
                    className={`flex items-center gap-1 px-4 py-3 rounded-2xl font-black text-sm cursor-pointer transition-all ${
                      activePaymentMethods.includes(method)
                        ? "bg-blue-600 text-white shadow-lg shadow-blue-100"
                        : "bg-slate-100 text-slate-500 hover:bg-slate-200"
                    }`}
                  >
                    <input type="checkbox" checked={activePaymentMethods.includes(method)} onChange={() => togglePaymentMethod(method)} className="sr-only" />
                    {PAYMENT_ICONS[method]} {methodDisplayLabel(method)}
                  </label>
                ))}
              </div>

              <div className="flex flex-col gap-4">
                {activePaymentMethods.map((method) => (
                  <div key={method} className="bg-slate-50 rounded-2xl p-5 space-y-3">
                    <p className="text-sm font-black text-slate-600">{methodDisplayLabel(method)}</p>
                    {method === "efectivo" && (
                      <PaymentField
                        label="Monto en Bs"
                        value={String((payments.efectivo as CashPayment).amount || "")}
                        onChange={(v) => {
                          const amt = r2(parseFloat(v) || 0);
                          updatePayment("efectivo", { amount: amt, change: r2(Math.max(0, amt - totalConIgtfVes)) });
                        }}
                        placeholder="0.00"
                        fullAmount={fillAmountFor("efectivo")}
                        rate={rate}
                      />
                    )}
                    {method === "dolares" && (
                      <PaymentField
                        label="Monto en USD"
                        value={String((payments.dolares as DollarPayment).amount || "")}
                        onChange={(v) => {
                          const amt = r2(parseFloat(v) || 0);
                          updatePayment("dolares", { amount: amt, change: 0 });
                        }}
                        placeholder="0.00"
                        fullAmount={fillAmountFor("dolares")}
                      />
                    )}
                    {method === "tarjeta" && (
                      <>
                        {cardVouchers.length === 0 ? (
                          <PaymentField label="Monto en Bs" value={String(cardPayment.amount || "")} onChange={(v) => updatePayment("tarjeta", { amount: r2(parseFloat(v) || 0) })} placeholder="0.00" fullAmount={fillAmountFor("tarjeta")} rate={rate} />
                        ) : (
                          <div className="space-y-2">
                            <div className="flex items-baseline justify-between">
                              <label className="text-[10px] font-bold text-slate-600">Operaciones del punto</label>
                              <span className="text-[10px] font-bold text-slate-500">
                                {cardVouchers.length} operaciones · total Bs {cardVouchersTotal.toFixed(2)}
                              </span>
                            </div>
                            {cardVouchers.map((v, i) => (
                              <div key={i} className="flex gap-1.5 items-center">
                                <input
                                  type="number"
                                  step="0.01"
                                  value={v.amount || ""}
                                  placeholder="Monto"
                                  onChange={(e) => {
                                    const next = [...cardVouchers];
                                    next[i] = { ...v, amount: r2(parseFloat(e.target.value) || 0) };
                                    setCardVouchers(next);
                                  }}
                                  className="w-24 px-2 py-2 bg-white border border-slate-300 rounded-xl text-xs font-bold text-slate-900 outline-none"
                                />
                                <input
                                  value={v.reference}
                                  placeholder="Nº operación"
                                  onChange={(e) => {
                                    const next = [...cardVouchers];
                                    next[i] = { ...v, reference: e.target.value };
                                    setCardVouchers(next);
                                  }}
                                  className="flex-1 min-w-0 px-2 py-2 bg-white border border-slate-300 rounded-xl text-xs font-bold text-slate-900 outline-none"
                                />
                                <select
                                  value={v.cardType}
                                  onChange={(e) => {
                                    const next = [...cardVouchers];
                                    next[i] = { ...v, cardType: e.target.value };
                                    setCardVouchers(next);
                                  }}
                                  className="w-[92px] px-1 py-2 bg-white border border-slate-300 rounded-xl text-[10px] font-bold text-slate-800 outline-none"
                                >
                                  <option value="">Tipo</option>
                                  {CARD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                                </select>
                                <button
                                  type="button"
                                  onClick={() => setCardVouchers(cardVouchers.filter((_, j) => j !== i))}
                                  className="px-1.5 py-2 text-slate-400 hover:text-red-500 text-xs font-black"
                                  title="Quitar operación"
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              // La primera operación arranca con el monto ya tipeado,
                              // para que el cajero solo lo reparta en vez de reescribirlo.
                              const next = cardVouchers.length === 0
                                ? [{ amount: cardPayment.amount || 0, reference: "", cardType: cardPayment.cardType }]
                                : [...cardVouchers, { amount: 0, reference: "", cardType: cardPayment.cardType }];
                              setCardVouchers(next);
                            }}
                            className="text-[10px] font-black text-blue-600 hover:text-blue-700"
                          >
                            {cardVouchers.length === 0 ? "+ Dividir en varias tarjetas" : "+ Otra operación"}
                          </button>
                        </div>
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 mb-1 block">Tipo de tarjeta</label>
                          <select
                            value={(payments.tarjeta as CardPayment).cardType}
                            onChange={(e) => updatePayment("tarjeta", { cardType: e.target.value })}
                            className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                          >
                            <option value="">Tipo de tarjeta</option>
                            {CARD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                          </select>
                        </div>
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 mb-1 block">Cuenta destino</label>
                          <select
                            value={(payments.tarjeta as CardPayment).bankAccountId || ""}
                            onChange={(e) => {
                              const acc = bancoAccounts.find((a) => a.id === e.target.value);
                              updatePayment("tarjeta", { bankAccountId: e.target.value, punto: acc?.banco || "" });
                            }}
                            className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                          >
                            <option value="">Selecciona cuenta</option>
                            {bancoAccounts.map((a) => <option key={a.id} value={a.id}>{a.alias || a.banco}</option>)}
                          </select>
                        </div>
                      </>
                    )}
                    {method === "pagomovil" && (
                      <>
                        <PaymentField label="Monto en Bs" value={String((payments.pagomovil as MobilePayment).amount || "")} onChange={(v) => updatePayment("pagomovil", { amount: r2(parseFloat(v) || 0) })} placeholder="0.00" fullAmount={fillAmountFor("pagomovil")} rate={rate} />
                        <PaymentField label="Referencia" value={(payments.pagomovil as MobilePayment).reference} onChange={(v) => updatePayment("pagomovil", { reference: v })} placeholder="Número de referencia" />
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 mb-1 block">Cuenta destino</label>
                          <select
                            value={(payments.pagomovil as MobilePayment).bankAccountId || ""}
                            onChange={(e) => {
                              const acc = bancoAccounts.find((a) => a.id === e.target.value);
                              updatePayment("pagomovil", { bankAccountId: e.target.value, bank: acc?.banco || "" });
                            }}
                            className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                          >
                            <option value="">Selecciona cuenta</option>
                            {bancoAccounts.map((a) => <option key={a.id} value={a.id}>{a.alias || a.banco}</option>)}
                          </select>
                        </div>
                      </>
                    )}
                    {method === "biopago" && (
                      <>
                        <PaymentField label="Monto en Bs" value={String((payments.biopago as BiopagoPayment).amount || "")} onChange={(v) => updatePayment("biopago", { amount: r2(parseFloat(v) || 0) })} placeholder="0.00" fullAmount={fillAmountFor("biopago")} rate={rate} />
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 mb-1 block">Banco</label>
                          <select
                            value={(payments.biopago as BiopagoPayment).bank}
                            onChange={(e) => updatePayment("biopago", { bank: e.target.value })}
                            className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                          >
                            <option value="">Banco</option>
                            {VENEZUELAN_BANKS.map((b) => <option key={b} value={b}>{b}</option>)}
                          </select>
                        </div>
                      </>
                    )}
                    {method === "cashea" && (
                      <>
                        {/* Cashea se cobra en divisas y muestra el equivalente en Bs.
                            El monto guardado sigue en Bs: el payload no cambia. */}
                        <CasheaAmountField
                          amountBs={(payments.cashea as CasheaPayment).amount || 0}
                          rate={rate}
                          fillAmountBs={fillAmountFor("cashea")}
                          onChange={(amountBs) => updatePayment("cashea", { amount: amountBs })}
                        />
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 mb-1 block">Cuenta destino</label>
                          <select
                            value={(payments.cashea as CasheaPayment).bankAccountId || ""}
                            onChange={(e) => updatePayment("cashea", { bankAccountId: e.target.value })}
                            className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                          >
                            <option value="">Selecciona cuenta</option>
                            {bancoAccounts.map((a) => <option key={a.id} value={a.id}>{a.alias || a.banco}</option>)}
                          </select>
                        </div>
                      </>
                    )}
                    {method === "credito" && (
                      <PaymentField label="Monto en Bs" value={String((payments.credito as CreditPayment).amount || "")} onChange={(v) => updatePayment("credito", { amount: r2(parseFloat(v) || 0) })} placeholder="0.00" fullAmount={fillAmountFor("credito")} rate={rate} />
                    )}
                    {method === "divisa_electronica" && (
                      <>
                        <PaymentField
                          label="Monto en USD"
                          value={String((payments.divisa_electronica as DivisaElectronicaPayment).amount || "")}
                          onChange={(v) => updatePayment("divisa_electronica", { amount: r2(parseFloat(v) || 0) })}
                          placeholder="0.00"
                          fullAmount={fillAmountFor("divisa_electronica")}
                        />
                        {divisaElectronicaAccounts.length > 0 && (
                          <div>
                            <label className="text-[10px] font-bold text-slate-600 mb-1 block">Caja divisa (destino)</label>
                            <select
                              value={(payments.divisa_electronica as DivisaElectronicaPayment).bankAccountId || ""}
                              onChange={(e) => updatePayment("divisa_electronica", { bankAccountId: e.target.value })}
                              className="w-full px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-800 outline-none"
                            >
                              {divisaElectronicaAccounts.map((a) => <option key={a.id} value={a.id}>{a.alias || a.banco}</option>)}
                            </select>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ))}
              </div>

              {exceso > VES_TOLERANCE && (
                <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-black text-slate-700">Asignar cambio (manual)</h3>
                    <span className="text-xs font-bold text-slate-500">
                      Pendiente: {formatPrice(Math.max(0, cambioPendiente) / rate)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500">
                    Reparte el vuelto. Usa <strong>Completar cambio</strong> para asignarlo automáticamente en efectivo Bs.
                  </p>
                  {manualChanges.map((entry, idx) => (
                    <div
                      key={idx}
                      /* Phone: two columns (type + remove / then one full-width row per
                         value). The old `grid-cols-12` gave the bank select
                         `col-span-2` (~48px at 390) so its name and chevron were
                         cut and change could not be assigned (specs S3, S4, S7).
                         `lg:grid-cols-12` reproduces the desktop row exactly. */
                      className="grid grid-cols-2 gap-2 rounded-2xl border border-slate-200 p-2 lg:grid-cols-12 lg:items-center lg:rounded-none lg:border-0 lg:p-0"
                    >
                      <div className="col-span-1 min-w-0 lg:col-span-4">
                        <select
                          value={entry.tipo}
                          onChange={(e) => updateManualChange(idx, { tipo: e.target.value as ManualChangeType })}
                          className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs max-lg:min-h-11 max-lg:text-base font-bold outline-none"
                        >
                          <option value="efectivoVes">Efectivo Bs</option>
                          <option value="efectivoUsd">Efectivo USD</option>
                          <option value="movil">Pago móvil</option>
                          <option value="credito">Crédito</option>
                        </select>
                      </div>
                      <div className="col-span-2 min-w-0 lg:col-span-3">
                        <input
                          type="number"
                          step="0.01"
                          value={entry.amount || ""}
                          onChange={(e) => updateManualChange(idx, { amount: r2(parseFloat(e.target.value) || 0) })}
                          placeholder="0.00"
                          className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs max-lg:min-h-11 max-lg:text-base font-bold outline-none"
                        />
                      </div>
                      {entry.tipo === "movil" && (
                        <>
                          <div className="col-span-2 min-w-0 lg:col-span-2">
                            <select
                              value={entry.bank}
                              onChange={(e) => updateManualChange(idx, { bank: e.target.value })}
                              aria-label="Banco"
                              className="w-full px-2 py-2 bg-white border border-slate-300 rounded-xl text-xs max-lg:min-h-11 max-lg:text-base font-bold outline-none"
                            >
                              <option value="">Banco</option>
                              {VENEZUELAN_BANKS.map((b) => <option key={b} value={b}>{b}</option>)}
                            </select>
                          </div>
                          <div className="col-span-1 min-w-0 lg:col-span-2">
                            <input
                              type="text"
                              value={entry.reference}
                              onChange={(e) => updateManualChange(idx, { reference: e.target.value })}
                              placeholder="Ref"
                              className="w-full px-2 py-2 bg-white border border-slate-300 rounded-xl text-xs max-lg:min-h-11 max-lg:text-base font-bold outline-none"
                            />
                          </div>
                        </>
                      )}
                      {/* DOM order is unchanged (remove last) so the desktop
                          12-column auto-placement is byte-identical; only the
                          phone grid places it beside the type select. */}
                      <div className="col-span-1 max-lg:col-start-2 max-lg:row-start-1 max-lg:justify-self-end lg:col-span-1">
                        <button
                          onClick={() => removeManualChange(idx)}
                          aria-label="Quitar cambio"
                          className="text-red-500 hover:text-red-700 text-lg font-bold max-lg:flex max-lg:size-11 max-lg:items-center max-lg:justify-center max-lg:rounded-xl max-lg:border max-lg:border-slate-200 max-lg:bg-white"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  ))}
                  <div className="flex gap-3">
                    <button onClick={addManualChange} className="text-xs font-bold text-blue-600 hover:underline">
                      + Agregar otro cambio
                    </button>
                    {cambioPendiente > VES_TOLERANCE && (
                      <button
                        onClick={() =>
                          setManualChanges((prev) => [
                            ...prev,
                            { tipo: "efectivoVes", amount: cambioPendiente, bank: "", reference: "" },
                          ])
                        }
                        className="text-xs font-bold text-emerald-600 hover:underline"
                      >
                        Completar cambio
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Phone: the two document actions leave the fixed footer so it can
                  carry only the total and the confirm action (S6). Same handlers
                  and same gating as the desktop footer. */}
              <div className="flex flex-col gap-2 lg:hidden">
                <p className="text-xs font-black text-slate-500 uppercase tracking-wider">
                  Documentos
                </p>
                <button
                  onClick={handleSaveQuote}
                  disabled={quoteDisabled}
                  title={quoteBlocked ?? undefined}
                  className="flex min-h-12 w-full items-center justify-center rounded-2xl bg-emerald-600 text-sm font-black text-white transition-all active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {quoteLabel}
                </button>
                <button
                  onClick={handleSaveDeliveryNote}
                  disabled={deliveryNoteDisabled}
                  className="flex min-h-12 w-full items-center justify-center rounded-2xl bg-amber-600 text-sm font-black text-white transition-all active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Nota de entrega
                </button>
              </div>
            </div>

            <div className="space-y-6">
              <p className="text-xs font-black text-slate-500 uppercase tracking-wider">Resumen Fiscal</p>
              <div className="bg-slate-50 rounded-2xl p-5 space-y-4">
                <SummaryRow label="Base imponible:" bs={totals.taxableBaseBs} rate={rate} />
                {Object.entries(totals.vatByRateBs)
                  .sort(([a], [b]) => Number(a) - Number(b))
                  .map(([vat, amount]) => (
                    <SummaryRow key={vat} label={`IVA ${vat}%:`} bs={amount} rate={rate} />
                  ))}
                {totals.exemptTotalBs > 0 && (
                  <SummaryRow label="Monto exento:" bs={totals.exemptTotalBs} rate={rate} />
                )}
                <div className="h-px bg-slate-200" />
                <SummaryRow label="Total:" bs={totals.totalBs} rate={rate} bold highlight />
                {igtfVes > 0 && (
                  <SummaryRow label="IGTF 3%:" bs={igtfVes} rate={rate} amber />
                )}
                <SummaryRow label="Total a cobrar:" bs={totalConIgtfVes} rate={rate} large />
                <SummaryRow label="Total cubierto:" bs={totalPaid} rate={rate} large color={totalPaid >= totalConIgtfVes ? 'green' : 'red'} />
                {remaining > 0 && (
                  <SummaryRow label="Pendiente:" bs={remaining} rate={rate} large color="red" />
                )}
                {exceso > VES_TOLERANCE && (
                  <SummaryRow label="Vuelto:" bs={exceso} rate={rate} large color="amber" />
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Phone footer: total + the single confirm action, always reachable. */}
        <div className="shrink-0 border-t border-slate-100 bg-white px-4 pb-[calc(12px_+_var(--mobile-tabbar-safe-bottom))] pt-3 lg:hidden">
          <div className="flex items-start justify-between gap-3">
            <span className="pt-0.5 text-[11px] font-black uppercase tracking-wide text-slate-500">
              Total a cobrar
            </span>
            <span className="text-right">
              <span className="block text-base font-black text-slate-900 font-mono leading-tight">
                {formatBs(totalConIgtfVes)}
              </span>
              <span className="block text-[11px] font-bold text-slate-400 font-mono leading-tight">
                {formatUsd(rate > 0 ? totalConIgtfVes / rate : 0)}
              </span>
            </span>
          </div>
          {remaining > 0 && (
            <p className="mt-1 text-[11px] font-bold text-red-500">
              Pendiente: {formatBs(remaining)}
            </p>
          )}
          <button
            onClick={() => handlePaymentSubmit()}
            disabled={confirmDisabled}
            className="mt-2 flex min-h-14 w-full items-center justify-center rounded-2xl bg-blue-600 text-sm font-black text-white shadow-lg shadow-blue-100 transition-all active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {confirmLabel}
          </button>
        </div>

        <div className="hidden lg:block flex-shrink-0 p-6 pt-0">
          <div className="flex gap-3 pt-4 border-t border-slate-100">
            <button onClick={onClose} className="flex-1 py-3.5 bg-slate-100 text-slate-500 rounded-2xl font-black text-sm hover:bg-slate-200 transition-all">
              Cancelar
            </button>
            <button
              onClick={handleSaveQuote}
              disabled={quoteDisabled}
              title={quoteBlocked ?? undefined}
              className="flex-1 py-3.5 bg-emerald-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-emerald-100 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {quoteLabel}
            </button>
            <button
              onClick={handleSaveDeliveryNote}
              disabled={deliveryNoteDisabled}
              className="flex-1 py-3.5 bg-amber-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-amber-100 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Nota de entrega
            </button>
            <button
              onClick={() => handlePaymentSubmit()}
              disabled={confirmDisabled}
              className="flex-1 py-3.5 bg-blue-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-100 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
    )}
    {noFiscalOutcome && <NoFiscalOutcomeDialog onClose={onComplete} error={noFiscalPrintError} />}
    {gatePrompt !== null && createPortal(
      <div className="fixed inset-0 z-[210] flex items-center justify-center bg-black/40 backdrop-blur-md">
        <div className="bg-white rounded-[32px] shadow-2xl w-full max-w-md mx-4 p-6 flex flex-col gap-4 text-slate-800">
          <h3 className="text-lg font-black">
            {gatePrompt.requiresSupervisorPin ? "Autorización requerida" : "Confirmar venta sin stock"}
          </h3>
          <p className="text-sm font-medium text-slate-600">{gatePrompt.message}</p>
          {gateError !== null && (
            <p className="text-sm font-bold text-red-600 bg-red-50 border border-red-200 rounded-xl p-3">
              {gateError}
            </p>
          )}
          {gatePrompt.requiresSupervisorPin ? (
            <>
              <input
                type="password"
                inputMode="numeric"
                value={gatePin}
                onChange={(event) => setGatePin(event.target.value)}
                placeholder="PIN del agente"
                className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setGatePrompt(null); setGatePin(""); setGateError(null); }}
                  className="flex-1 py-3 bg-slate-100 text-slate-600 rounded-xl font-black text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={gatePin.trim() === ""}
                  onClick={() => {
                    const pin = gatePin.trim();
                    setGatePrompt(null);
                    setGateError(null);
                    void handlePaymentSubmit({ pin });
                  }}
                  className="flex-1 py-3 bg-blue-600 text-white rounded-xl font-black text-sm disabled:opacity-50"
                >
                  Autorizar
                </button>
              </div>
            </>
          ) : (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => { setGatePrompt(null); setGateError(null); }}
                className="flex-1 py-3 bg-slate-100 text-slate-600 rounded-xl font-black text-sm"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => { setGatePrompt(null); setGateError(null); void handlePaymentSubmit({ confirmStockZero: true }); }}
                className="flex-1 py-3 bg-blue-600 text-white rounded-xl font-black text-sm"
              >
                Confirmar venta
              </button>
            </div>
          )}
        </div>
      </div>,
      document.body
    )}
    </>
  );
}

function NoFiscalOutcomeDialog({ onClose, error }: { onClose: () => void; error?: string | null }) {
  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/30 backdrop-blur-md">
      <div className="bg-white rounded-[40px] shadow-2xl w-full max-w-md mx-4 p-8 flex flex-col gap-6 text-center">
        <div className="text-3xl font-black text-amber-500">Comprobante POS80</div>
        <p className="text-sm font-bold text-slate-500">
          La venta se registró y el comprobante salió por la POS80, pero la
          facturación digital falló.
        </p>
        {error && (
          <p className="text-sm font-bold text-red-600 bg-red-50 border border-red-200 rounded-2xl p-3">
            No se imprimió en la POS80: {error}
          </p>
        )}
        <button
          onClick={onClose}
          className="w-full py-3.5 bg-blue-600 text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-100 hover:scale-[1.02] active:scale-95 transition-all"
        >
          Aceptar
        </button>
      </div>
    </div>,
    document.body
  );
}

function SummaryRow({ label, bs, rate, bold, highlight, amber, large, color }: {
  label: string;
  bs: number;
  rate: number;
  bold?: boolean;
  highlight?: boolean;
  amber?: boolean;
  large?: boolean;
  color?: 'green' | 'red' | 'amber';
}) {
  const primaryClass = large ? 'text-lg' : 'text-sm';
  const colorClass = color === 'green' ? 'text-green-600' : color === 'red' ? 'text-red-500' : color === 'amber' ? 'text-amber-600' : highlight ? 'text-blue-600' : amber ? 'text-amber-600' : 'text-slate-700';
  return (
    <div className="flex justify-between items-start">
      <span className="font-bold text-slate-500 text-sm">{label}</span>
      <div className="text-right">
        <span className={`${primaryClass} font-black ${colorClass} leading-tight`}>
          {formatUsd(rate > 0 ? bs / rate : 0)}
        </span>
        <br />
        <span className="text-[10px] font-bold text-slate-400 leading-tight">
          {formatBs(bs)}
        </span>
      </div>
    </div>
  );
}

function PaymentField({ label, value, onChange, placeholder, fullAmount, rate }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; fullAmount?: number; rate?: number }) {
  const numVal = parseFloat(value) || 0;
  const showUsd = rate && rate > 1 && numVal > 0 && label.includes("Bs");
  return (
    <div>
      <label className="text-[10px] font-bold text-slate-600 mb-1 block">{label}</label>
      <div className="flex gap-2">
        <input
          type="number"
          step="0.01"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="flex-1 min-w-0 px-4 py-3 bg-white border border-slate-300 rounded-xl text-sm max-lg:text-base font-bold text-slate-900 placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-blue-500/20"
        />
        {fullAmount !== undefined && fullAmount > 0 && (
          <button
            type="button"
            onClick={() => onChange(String(r2(fullAmount)))}
            className="px-3 py-3 bg-emerald-500 text-white rounded-xl text-xs font-black hover:bg-emerald-600 transition-all whitespace-nowrap flex-shrink-0"
            title="Pago completo"
          >
            Total
          </button>
        )}
      </div>
      {showUsd && (
        <span className="text-[10px] text-slate-400 font-medium mt-1 block">
          ≈ $ {(numVal / rate).toFixed(2)}
        </span>
      )}
    </div>
  );
}
