"use client";
import { useState, useEffect } from "react";
import {
  HiOutlineXCircle,
  HiOutlineDocumentReport,
  HiOutlineCash,
} from "react-icons/hi";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { facturasService } from "../api/facturas.service";
import fiscalPrinterClient from "@/modules/cash-register/api/fiscal-printer-client";
import { toBs2, reconcileFiscalTotal } from "@/modules/cash-register/lib/money";
import { mapVatToTaxCode } from "@/modules/cash-register/lib/fiscal-payload";
import { buildFallbackNote } from "@/modules/cash-register/lib/fiscal-fallback";
import { printNoFiscalTicket, prepairPrinter } from "@/modules/cash-register/lib/pos80-print";
import { resolveTerminalChannel, type SaleChannel } from "@/modules/cash-register/lib/channel-detect";
import { documentChannelBlockReason } from "@/modules/cash-register/lib/fiscal-fallback-flow";
import type { TicketHeader } from "@/modules/cash-register/lib/pos80-ticket";
import {
  decideNotaCreditoOutcome,
  type NotaCreditoDecision,
  type NotaCreditoDetallePayload,
  type NotaCreditoLineSelection,
  buildNotaCreditoLineSelection,
  validateNotaCreditoLine,
  validateNotaCreditoLineSelection,
  computeNotaCreditoLineTotal,
  computeNotaCreditoSelectionTotals,
  resolveNotaCreditoPaymentMethod,
  mapMetodoPagoToFiscalUnit,
  NOTA_CREDITO_METODO_FALLBACK,
  notaCreditoPaymentOptions,
  notaCreditoSaleChannels,
  isNotaCreditoChannelMismatch,
  describeNotaCreditoChannelMismatch,
} from "../lib/nota-credito-flow";
import type { FacturaListItem, FacturaDetail } from "../types";

interface FacturaNotaCreditoDialogProps {
  factura: FacturaListItem;
  onClose: () => void;
  onSuccess: () => void;
  mode?: "legacy" | "tfhka";
}

type Step = "loading" | "form" | "submitting" | "error" | "success" | "stored-not-printed";

interface StoredPrintContext {
  total: number;
  affectedDocument: string;
  reason: string;
}

// La nota quedo guardada pero el papel no salio por la maquina fiscal. Con el
// servicio fiscal vivo NO se ofrece la POS80: el comprobante tiene que salir por
// la maquina fiscal (Regla R7).
const NOTA_GUARDADA_SIN_PAPEL_FISCAL =
  "La nota de crédito se guardó y el stock fue devuelto, pero el comprobante no salió por la máquina fiscal.";
// Canal POS80: no hay maquina fiscal a la que pedirle el papel, asi que el
// comprobante se imprime por la POS80 bajo demanda (nunca solo).
const NOTA_GUARDADA_SIN_PAPEL_POS80 =
  "El servicio fiscal no está en esta terminal: el comprobante de la nota sale por la POS80.";

function parseRif(rif: string): { tipo: string; numero: string } {
  const cleaned = rif.replace(/-/g, "").trim().toUpperCase();
  if (/^[JVE PG]/.test(cleaned)) {
    return { tipo: cleaned[0], numero: cleaned.slice(1) };
  }
  return { tipo: "J", numero: cleaned || "000000000" };
}

function uuidv4(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function formatTicketDate(input: string): string {
  const d = new Date(input);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function emitirNotaCreditoFiscal(
  detail: FacturaDetail,
  motivo: string,
  detalles: NotaCreditoDetallePayload[],
  lineas: NotaCreditoLineSelection[],
  totalVes: number,
  metodoPagoFallback: string,
): Promise<void> {
  const rif = parseRif(detail.cliente_rif || "");
  const productoPorDetalle = new Map(lineas.map((l) => [l.detalleFacturaId, l.productoId]));
  const payload = {
    customer: {
      name: detail.cliente_nombre,
      document: `${rif.tipo}${rif.numero}`,
      address: detail.cliente_direccion || "",
    },
    // Solo las lineas seleccionadas: el comprobante fiscal tambien acredita lo
    // elegido, nunca la factura completa.
    items: detalles.map((d) => ({
      description: d.descripcion,
      quantity: d.cantidad,
      // precio_unitario_ves viene como BASE sin IVA desde la BD: lo llevamos a
      // CON IVA (2 decimales) para respetar la convencion unica del sistema fiscal.
      unit_price: toBs2(d.precio_unitario_ves * (1 + (d.iva_porcentaje || 0) / 100)),
      // Un IVA nulo/ausente de la BD cae al default 0 -> EXENTO (y un 0 explícito también).
      tax_code: mapVatToTaxCode(d.iva_porcentaje),
      sku: productoPorDetalle.get(d.detalle_factura_id) || "",
    })),
    payments: detail.transacciones?.length
      ? detail.transacciones.map((t) => ({
          method: mapMetodoPagoToFiscalUnit(t.metodo_pago ?? metodoPagoFallback),
          amount: toBs2(t.monto_original || t.monto_ves),
          currency: (t.moneda === "USD" ? "USD" : "VES") as "VES" | "USD",
          ...(t.moneda === "USD" && t.tasa_cambio ? { exchange_rate: t.tasa_cambio } : {}),
        }))
      : [{ method: mapMetodoPagoToFiscalUnit(metodoPagoFallback), amount: toBs2(totalVes), currency: "VES" as const }],
    prices_include_tax: true,
    dry_run: false,
    affected_fiscal_number: detail.numero_control,
    affected_invoice_date: detail.fecha_emision
      ? new Date(detail.fecha_emision).toLocaleDateString("es-VE")
      : undefined,
    reason: motivo,
  };
  const result = await fiscalPrinterClient.createCreditNote(payload);
  const recon = reconcileFiscalTotal(result.total, payload.items);
  if (recon) console.error("❌ [FacturaNotaCreditoDialog]", recon);
  if (!result.fiscal_number) {
    throw new Error("La impresora fiscal no devolvió número de control");
  }
}

export default function FacturaNotaCreditoDialog({ factura, onClose, onSuccess, mode = "legacy" }: FacturaNotaCreditoDialogProps) {
  const [step, setStep] = useState<Step>("loading");
  const [detail, setDetail] = useState<FacturaDetail | null>(null);
  const [lineas, setLineas] = useState<NotaCreditoLineSelection[]>([]);
  const [motivo, setMotivo] = useState("");
  const [metodoPago, setMetodoPago] = useState("Efectivo");
  // Devolver por un canal que la venta no uso deja al cajon pagando plata que no
  // recibio. Se permite, pero con confirmacion explicita del operador.
  const [canalConfirmado, setCanalConfirmado] = useState(false);
  const [moneda, setMoneda] = useState("VES");
  const [errorMsg, setErrorMsg] = useState("");
  const [errorHint, setErrorHint] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const [storedContext, setStoredContext] = useState<StoredPrintContext | null>(null);
  const [storedReason, setStoredReason] = useState("");
  const [printState, setPrintState] = useState<"idle" | "printing" | "printed" | "failed">("idle");
  const [printError, setPrintError] = useState("");
  // Canal DETECTADO de la terminal para esta nota (no se configura). Decide si
  // el comprobante sale por la maquina fiscal o por la POS80 (Regla R7).
  const [channel, setChannel] = useState<SaleChannel | null>(null);
  const [channelReason, setChannelReason] = useState("");

  useEffect(() => {
    facturasService.detail(factura.id)
      .then((d) => {
        setDetail(d);
        setLineas(buildNotaCreditoLineSelection(d.detalles));
        // La nota devuelve el dinero por donde entro: hereda el metodo de la
        // venta que acredita. Arrancar en "Efectivo" le restaba al cajon de
        // efectivo un monto que nunca recibio y el arqueo no cuadraba.
        // Un `null` significa "hay pagos pero ninguno reconocible": aca hay un
        // operador mirando el selector, asi que se muestra el default editable.
        setMetodoPago(
          resolveNotaCreditoPaymentMethod(d.transacciones) ?? NOTA_CREDITO_METODO_FALLBACK,
        );
        setStep("form");
      })
      .catch(() => {
        setErrorMsg("No se pudo cargar el detalle de la factura");
        setErrorHint("");
        setStep("error");
      });
  }, [factura.id]);

  const applyDecision = (decision: NotaCreditoDecision, context: StoredPrintContext) => {
    if (decision.step === "emitted-not-persisted") {
      // El documento fiscal ya existe pero nada se guardo: no se imprime, no se
      // ofrece "No Fiscal" y no se refresca la tabla como si se hubiera guardado.
      setErrorMsg(decision.message);
      setErrorHint(
        "El comprobante fiscal ya existe: no vuelva a emitir la nota. Contacte a soporte para regularizar la persistencia y la devolución del stock.",
      );
      setStep("error");
      return;
    }
    if (decision.step === "error") {
      setErrorMsg(decision.message);
      setErrorHint("No se guardó la nota de crédito ni se imprimió ningún comprobante.");
      setStep("error");
      return;
    }
    if (decision.step === "stored-not-printed") {
      setStoredContext(context);
      setStoredReason(decision.reason ?? "");
      setSuccessMsg(decision.message);
      setPrintState("idle");
      setPrintError("");
      setStep("stored-not-printed");
      // La NC ya se guardó (y el stock ya se devolvió): refrescamos la tabla sin
      // cerrar el diálogo, para que el operador pueda imprimir el "No Fiscal".
      onSuccess();
      return;
    }
    setSuccessMsg(decision.message);
    setStep("success");
    setTimeout(onSuccess, 1500);
  };

  const toggleLinea = (index: number) => {
    setLineas((prev) =>
      prev.map((l, i) => (i === index ? { ...l, seleccionada: !l.seleccionada } : l)),
    );
  };

  const setCantidadLinea = (index: number, cantidad: string) => {
    setLineas((prev) => prev.map((l, i) => (i === index ? { ...l, cantidad } : l)));
  };

  const handleEmit = async () => {
    if (!detail) return;
    if (!motivo.trim()) {
      setErrorMsg("El motivo es obligatorio");
      return;
    }
    // Con la seleccion invalida el boton ya esta deshabilitado y los motivos se
    // muestran al lado; este guard es defensa extra y no imprime nada.
    if (validateNotaCreditoLineSelection(lineas).length > 0) return;
    const canalesVenta = notaCreditoSaleChannels(detail.transacciones);
    const canalDistinto = isNotaCreditoChannelMismatch(metodoPago, detail.transacciones);
    if (canalDistinto && !canalConfirmado) return;

    const seleccion = computeNotaCreditoSelectionTotals(lineas);

    // En el mismo gesto del click: WebUSB exige activacion para pedir la POS80.
    // El canal se DETECTA antes de decidir: con el servicio fiscal vivo la nota
    // tiene que salir por la maquina fiscal y la POS80 no se prepara siquiera.
    const detected = await resolveTerminalChannel();
    setChannel(detected.channel);
    setChannelReason(detected.reason);
    if (detected.channel === "pos80") await prepairPrinter();
    setStep("submitting");

    // Total a acreditar = SOLO las lineas seleccionadas, nunca la factura completa.
    const totalVes = seleccion.totalVes;
    const tasa = detail.tasa_cambio > 0 ? detail.tasa_cambio : 1;
    const montoOriginal = moneda === "USD" ? Math.round((totalVes / tasa) * 100) / 100 : totalVes;
    const movimiento = {
      moneda,
      monto_original: montoOriginal,
      tasa_cambio: moneda === "USD" ? tasa : undefined,
      metodo_pago: metodoPago,
      // Queda escrito en la transaccion y en el cierre: esta devolucion salio por
      // un canal que la venta no uso, y por eso ese cajon no puede cuadrar.
      descripcion: canalDistinto
        ? `Devolución por ${metodoPago} de una venta cobrada con ${canalesVenta.join(", ")}`
        : undefined,
    };
    const context: StoredPrintContext = {
      total: totalVes,
      affectedDocument: detail.numero_control,
      reason: motivo.trim(),
    };

    if (mode === "tfhka") {
      const rif = parseRif(detail.cliente_rif || "");
      const detallePorId = new Map(detail.detalles.map((d) => [d.id, d]));
      const authProfile = useAuthStore.getState().profile;
      const rifEmisor = (authProfile as any)?.rif || (authProfile as any)?.rifPharmacy || "J-00000000-0";

      const tfhkaPayload = {
        id_pharmacy: detail.pharmacy_id,
        rif_emisor: rifEmisor,
        entidad: undefined,
        tasa_cambio: detail.tasa_cambio,
        tracking_id: uuidv4(),
        numero_control_interno: `NC-${Date.now()}`,
        cliente: {
          tipo_identificacion: rif.tipo,
          numero_identificacion: rif.numero,
          razon_social: detail.cliente_nombre,
          direccion: detail.cliente_direccion || "NO DISPONIBLE",
          telefono: "",
          correo: detail.cliente_correo || "NO DISPONIBLE",
        },
        documento_afectado: {
          numero_documento: detail.numero_control,
          fecha_emision: detail.fecha_emision,
          monto_total: totalVes,
          motivo: motivo.trim(),
        },
        items: seleccion.detalles.map((d) => ({
          descripcion: d.descripcion,
          codigo_plu: detallePorId.get(d.detalle_factura_id)?.producto_id || "000",
          cantidad: d.cantidad,
          precio_unitario: d.precio_unitario_ves,
          vat: d.iva_porcentaje,
          es_exento: false,
        })),
        sesion_caja_id: detail.sesion_caja_id,
        factura_id: detail.id,
        detalles_persist: seleccion.detalles.map((d) => ({
          detalle_factura_id: d.detalle_factura_id,
          descripcion: d.descripcion,
          cantidad: d.cantidad,
          precio_unitario_ves: d.precio_unitario_ves,
          iva_porcentaje: d.iva_porcentaje,
          subtotal_ves: toBs2(d.cantidad * d.precio_unitario_ves),
        })),
        movimientos_persist: [movimiento],
      };

      try {
        const outcome = await facturasService.createCreditNoteTFHKA(tfhkaPayload);
        applyDecision(
          decideNotaCreditoOutcome({
            persisted: outcome.persisted,
            persistError: outcome.persistError,
            fiscallyEmitted: true,
            printed: true,
          }),
          context,
        );
      } catch (e) {
        // Fallo de transporte/HTTP: nada se emitio ni se persistio; error real
        // del backend, sin imprimir.
        console.error("❌ [FacturaNotaCreditoDialog] Persistencia TFHKA de la NC falló:", e);
        applyDecision(decideNotaCreditoOutcome({ persisted: false, persistError: e }), context);
      }
      return;
    }

    const localPayload = {
      factura_id: detail.id,
      sesion_caja_id: detail.sesion_caja_id,
      numero_control: `NC-${Date.now()}`,
      motivo: motivo.trim(),
      tasa_cambio: detail.tasa_cambio,
      observaciones: undefined,
      detalles: seleccion.detalles,
      movimientos_caja: [movimiento],
    };

    // Legacy: SIEMPRE primero persistir. Si falla, no hay exito ni impresion.
    try {
      await facturasService.createCreditNote(localPayload);
    } catch (e) {
      console.error("❌ [FacturaNotaCreditoDialog] Persistencia de la NC falló:", e);
      applyDecision(decideNotaCreditoOutcome({ persisted: false, persistError: e }), context);
      return;
    }

    // Solo con la NC ya guardada se intenta la impresora fiscal, y solo si el
    // canal detectado es fiscal: sin servicio fiscal no hay maquina fiscal a la
    // que pedirle el papel, y el comprobante sale por la POS80 bajo demanda con
    // un click explicito (nunca solo). Si la maquina falla con el servicio vivo,
    // la nota queda guardada y se informa el motivo: no se cruza de canal (R7).
    if (detected.channel !== "fiscal") {
      applyDecision(
        decideNotaCreditoOutcome({
          persisted: true,
          printed: false,
          printError: new Error(NOTA_GUARDADA_SIN_PAPEL_POS80),
        }),
        context,
      );
      return;
    }

    try {
      await emitirNotaCreditoFiscal(detail, motivo.trim(), seleccion.detalles, lineas, totalVes, metodoPago);
    } catch (e) {
      console.error("❌ [FacturaNotaCreditoDialog] Impresión fiscal de la NC falló:", e);
      applyDecision(
        decideNotaCreditoOutcome({ persisted: true, printed: false, printError: e }),
        context,
      );
      return;
    }
    applyDecision(decideNotaCreditoOutcome({ persisted: true, printed: true }), context);
  };

  const handlePrintNoFiscal = async () => {
    if (!detail || !storedContext) return;
    setPrintState("printing");
    setPrintError("");

    // El canal se resuelve ANTES de imprimir (Regla R7): la POS80 solo saca el
    // papel cuando esta terminal emite por la POS80. Con el servicio fiscal vivo
    // el comprobante tiene que salir por la maquina fiscal y un fallo es error
    // con motivo, no un comprobante por el otro canal.
    const detected = await resolveTerminalChannel();
    setChannel(detected.channel);
    setChannelReason(detected.reason);
    const blocked = documentChannelBlockReason("la nota de crédito", detected);
    if (blocked) {
      setPrintState("failed");
      setPrintError(blocked);
      return;
    }

    await prepairPrinter();

    const note = buildFallbackNote();
    const profileData = useAuthStore.getState().profile;
    const header: TicketHeader = {
      name: String(profileData?.pharmacyName || profileData?.name_group || profileData?.name || ""),
      rif: String(profileData?.rif || ""),
      address: String(profileData?.pharmacyAddress || ""),
      phone: String(profileData?.pharmacyPhone || ""),
    };

    const result = await printNoFiscalTicket({
      kind: "credit-note",
      header,
      title: "NOTA DE CREDITO",
      controlNumber: note.numero_control,
      trackingId: note.tracking_id,
      date: formatTicketDate(note.fecha),
      customerName: detail.cliente_nombre || "Cliente General",
      customerDoc: detail.cliente_rif || "V-00000000",
      affectedDoc: storedContext.affectedDocument,
      reason: storedContext.reason || undefined,
      total: storedContext.total,
    });

    if (result.printed) {
      setPrintState("printed");
      return;
    }
    setPrintState("failed");
    setPrintError(result.error || "No se pudo imprimir en la POS80");
  };

  const formatMoney = (n: number) => n.toFixed(2);

  // Derivados de la seleccion: el renderer solo muestra, la matematica vive en
  // el modulo puro (modules/facturas/lib/nota-credito-flow.ts).
  const seleccion = computeNotaCreditoSelectionTotals(lineas);
  const problemasSeleccion = validateNotaCreditoLineSelection(lineas);
  const razones = [
    ...(motivo.trim() ? [] : ["Ingresá el motivo de la nota de crédito."]),
    ...problemasSeleccion,
  ];

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/30 backdrop-blur-sm p-4">
      <div className="bg-white rounded-[32px] shadow-xl w-full max-w-2xl max-h-[90vh] max-lg:overflow-x-hidden overflow-y-auto animate-in fade-in duration-200">
        <div className="sticky top-0 bg-white z-10 flex items-center justify-between p-6 border-b border-[#E4E7EB]">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-amber-500 text-white rounded-xl shadow-sm">
              <HiOutlineDocumentReport size={22} />
            </div>
            <div>
              <h2 className="text-lg font-bold text-[#0F172A] tracking-tight">Emitir Nota de Crédito</h2>
              <span className="text-xs font-semibold text-slate-400 font-mono">{factura.numero_control}</span>
            </div>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-[#F1F3F5] rounded-xl transition-all duration-200">
            <HiOutlineXCircle size={22} className="text-slate-400" />
          </button>
        </div>

        {step === "loading" && (
          <div className="p-8 flex flex-col items-center gap-4">
            <div className="animate-spin rounded-full h-10 w-10 border-4 border-[#E4E7EB] border-t-[#1E3A5F]" />
            <p className="text-sm font-bold text-slate-400">Cargando el detalle de la factura...</p>
          </div>
        )}

        {step === "error" && (
          <div className="p-8 flex flex-col items-center gap-4 text-center">
            <div className="p-5 bg-red-50 rounded-full text-red-500">
              <HiOutlineXCircle size={48} />
            </div>
            <p className="text-sm font-bold text-red-600 max-w-md">{errorMsg}</p>
            {errorHint && (
              <p className="text-xs text-slate-400 max-w-md">{errorHint}</p>
            )}
            <button
              onClick={onClose}
              className="px-6 py-3 bg-[#1E3A5F] hover:bg-[#0F172A] text-white rounded-xl font-bold text-sm transition-all duration-200"
            >
              Cerrar
            </button>
          </div>
        )}

        {step === "success" && (
          <div className="p-8 flex flex-col items-center gap-4 text-center">
            <div className="p-5 rounded-full bg-[#059669]/10 text-[#059669]">
              <HiOutlineDocumentReport size={48} />
            </div>
            <p className="text-sm font-bold text-[#059669]">{successMsg}</p>
          </div>
        )}

        {step === "stored-not-printed" && (
          <div className="p-8 flex flex-col items-center gap-4 text-center">
            <div className="p-5 bg-amber-50 rounded-full text-amber-500">
              <HiOutlineDocumentReport size={48} />
            </div>
            <p className="text-sm font-bold text-amber-700 max-w-md">
              {channel === "fiscal" ? NOTA_GUARDADA_SIN_PAPEL_FISCAL : successMsg}
            </p>
            {storedReason && (
              <p className="text-[11px] text-slate-400 max-w-md">
                Detalle: {storedReason}
              </p>
            )}
            {channel === "fiscal" && (
              <p className="text-[11px] font-bold text-amber-800 bg-amber-50 rounded-xl px-4 py-3 max-w-md">
                El servicio fiscal está activo en esta terminal: el comprobante tiene que salir por la
                máquina fiscal y no se imprime por la POS80.
                {channelReason ? ` ${channelReason}` : ""}
              </p>
            )}
            {channel === "pos80" && printState !== "printed" && (
              <p className="text-[11px] font-bold text-slate-500 bg-[#F8FAFC] rounded-xl px-4 py-3 max-w-md">
                El servicio fiscal no está en esta terminal: el comprobante sale por la POS80.
              </p>
            )}
            {printState === "printed" && (
              <p className="text-xs font-bold text-[#059669]">
                Comprobante impreso en la POS80.
              </p>
            )}
            {printState === "failed" && (
              <p className="text-xs font-bold text-red-500 max-w-md">
                {printError || "No se pudo imprimir el comprobante."}
              </p>
            )}
            <div className="flex gap-3 justify-center pt-2">
              <button
                onClick={onClose}
                className="px-5 py-2.5 bg-[#F8FAFC] hover:bg-[#F1F3F5] text-slate-600 rounded-xl font-bold text-xs transition-all duration-200 border border-[#E4E7EB]"
              >
                Cerrar
              </button>
              {channel === "pos80" && (
                <button
                  onClick={handlePrintNoFiscal}
                  disabled={printState === "printing" || printState === "printed"}
                  className="px-5 py-2.5 bg-amber-500 hover:bg-amber-600 text-white rounded-xl font-bold text-xs transition-all duration-200 shadow-sm disabled:opacity-50 disabled:hover:bg-amber-500"
                >
                  {printState === "printing"
                    ? "Imprimiendo..."
                    : printState === "printed"
                      ? "Impreso"
                      : "Imprimir comprobante"}
                </button>
              )}
            </div>
          </div>
        )}

        {(step === "form" || step === "submitting") && detail && (
          <div className="p-6 space-y-5">
            <div className="bg-[#F8FAFC] rounded-2xl p-4 border border-[#E4E7EB]">
              <h3 className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3">Datos de la factura</h3>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <span className="text-slate-400 block">Cliente</span>
                  <span className="font-bold text-[#0F172A]">{detail.cliente_nombre}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">RIF</span>
                  <span className="font-bold text-slate-700 font-mono">{detail.cliente_rif || "—"}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Total VES</span>
                  <span className="font-bold text-[#1E3A5F] font-mono">Bs {formatMoney(detail.total_ves)}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Total USD</span>
                  <span className="font-bold text-slate-700 font-mono">$ {formatMoney(detail.total_usd)}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Base imponible</span>
                  <span className="font-bold text-slate-700 font-mono">Bs {formatMoney(detail.base_imponible_ves)}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">IVA</span>
                  <span className="font-bold text-slate-700 font-mono">Bs {formatMoney(detail.iva_monto_ves)}</span>
                </div>
              </div>
            </div>

            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-2">
                Motivo de la nota de crédito
              </label>
              <textarea
                value={motivo}
                onChange={(e) => setMotivo(e.target.value)}
                placeholder="Describí el motivo de la nota de crédito..."
                className="w-full p-3 text-sm font-semibold bg-[#F8FAFC] border border-[#E4E7EB] rounded-xl outline-none transition-all duration-200 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/10 min-h-[80px] resize-none placeholder:text-slate-300"
              />
            </div>

            <div className="bg-[#F8FAFC] rounded-2xl p-4 border border-[#E4E7EB]">
              <h3 className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-3 flex items-center gap-2">
                <HiOutlineCash size={14} />
                Información de pago de la nota de crédito
              </h3>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-1.5">
                    Método de pago
                  </label>
                  <select
                    value={metodoPago}
                    onChange={(e) => {
                      setMetodoPago(e.target.value);
                      // La confirmacion es de UN canal concreto: si cambia el
                      // canal, la anterior no dice nada del nuevo.
                      setCanalConfirmado(false);
                    }}
                    className="w-full p-2.5 text-xs font-semibold bg-white border border-[#E4E7EB] rounded-xl outline-none transition-all duration-200 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/10"
                  >
                    {/* Derivadas de NOTA_CREDITO_METODOS: si el resolver aprende
                        un metodo y esto se escribe a mano, el select queda en
                        blanco y el operador elige cualquier cosa visible. */}
                    {notaCreditoPaymentOptions().map((opcion) => (
                      <option key={opcion.value} value={opcion.value}>
                        {opcion.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-1.5">
                    Moneda
                  </label>
                  <select
                    value={moneda}
                    onChange={(e) => setMoneda(e.target.value)}
                    className="w-full p-2.5 text-xs font-semibold bg-white border border-[#E4E7EB] rounded-xl outline-none transition-all duration-200 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/10"
                  >
                    <option value="VES">VES (Bs)</option>
                    <option value="USD">USD ($)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="bg-[#F8FAFC] rounded-2xl p-4 border border-[#E4E7EB]">
              <div className="flex items-center justify-between mb-3 gap-2">
                <h3 className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-2">
                  <HiOutlineCash size={14} />
                  Ítems a acreditar
                </h3>
                <span className="text-[10px] font-bold text-slate-400">
                  {seleccion.seleccionadas} de {seleccion.totalLineas} seleccionados
                </span>
              </div>
              <div className="space-y-2 max-h-48 max-lg:overflow-x-hidden overflow-y-auto">
                {lineas.map((l, i) => {
                  const problema = validateNotaCreditoLine(l);
                  return (
                    <div
                      key={l.detalleFacturaId || i}
                      className={`flex flex-wrap items-center gap-3 text-xs bg-white p-3 rounded-xl border transition-all duration-200 ${l.seleccionada ? "border-[#E4E7EB]/50" : "border-[#E4E7EB]/30 opacity-60"}`}
                    >
                      <input
                        type="checkbox"
                        checked={l.seleccionada}
                        onChange={() => toggleLinea(i)}
                        aria-label={`Acreditar ${l.descripcion}`}
                        className="h-4 w-4 shrink-0 accent-[#1E3A5F]"
                      />
                      <span className="font-semibold text-slate-700 truncate flex-1 min-w-[120px]">{l.descripcion}</span>
                      <span className="font-mono text-slate-400 text-[11px]">facturado x{l.cantidadFacturada}</span>
                      <div className="flex items-center gap-1.5">
                        <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Acreditar</label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={l.cantidad}
                          onChange={(e) => setCantidadLinea(i, e.target.value)}
                          disabled={!l.seleccionada}
                          className="w-20 p-2 text-xs font-mono font-semibold bg-[#F8FAFC] border border-[#E4E7EB] rounded-lg outline-none transition-all duration-200 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/10 disabled:opacity-50"
                        />
                      </div>
                      <span className="font-bold text-[#1E3A5F] font-mono w-24 text-right">
                        Bs {formatMoney(computeNotaCreditoLineTotal(l))}
                      </span>
                      {problema && (
                        <span className="w-full text-[10px] font-bold text-red-500">{problema}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-2xl px-4 py-3 bg-[#1E3A5F] text-white flex items-center justify-between">
              <div>
                <span className="block text-[10px] font-bold uppercase tracking-wider text-white/60">Total a acreditar</span>
                <span className="text-lg font-black font-mono">Bs {formatMoney(seleccion.totalVes)}</span>
              </div>
              <div className="text-right">
                <span className="block text-[10px] font-bold uppercase tracking-wider text-white/60">Ítems seleccionados</span>
                <span className="text-sm font-bold font-mono">{seleccion.seleccionadas} de {seleccion.totalLineas}</span>
              </div>
            </div>

            <div className="flex items-end justify-between gap-3 pt-2">
              <ul className="flex-1 space-y-1">
                {razones.map((razon) => (
                  <li key={razon} className="text-[10px] font-bold text-amber-600">• {razon}</li>
                ))}
                {isNotaCreditoChannelMismatch(metodoPago, detail?.transacciones) && (
                  <li className="space-y-2 pt-1">
                    <p className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3">
                      {describeNotaCreditoChannelMismatch(
                        metodoPago,
                        notaCreditoSaleChannels(detail?.transacciones),
                      )}
                    </p>
                    <label className="flex items-start gap-2 text-[11px] font-semibold text-slate-600">
                      <input
                        type="checkbox"
                        checked={canalConfirmado}
                        onChange={(e) => setCanalConfirmado(e.target.checked)}
                        className="h-4 w-4 mt-0.5 shrink-0 accent-[#059669]"
                      />
                      Entiendo que ese cajón no va a cuadrar y autorizo la devolución igual.
                    </label>
                  </li>
                )}
              </ul>
              <div className="flex gap-3 shrink-0">
                <button
                  onClick={onClose}
                  className="px-5 py-2.5 bg-[#F8FAFC] hover:bg-[#F1F3F5] text-slate-600 rounded-xl font-bold text-xs transition-all duration-200 border border-[#E4E7EB]"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleEmit}
                  disabled={
                    razones.length > 0 ||
                    step === "submitting" ||
                    (isNotaCreditoChannelMismatch(metodoPago, detail?.transacciones) && !canalConfirmado)
                  }
                  className="px-5 py-2.5 bg-[#059669] hover:bg-[#047857] text-white rounded-xl font-bold text-xs transition-all duration-200 shadow-sm disabled:opacity-50 disabled:hover:bg-[#059669]"
                >
                  {step === "submitting" ? "Emitiendo..." : "Emitir nota de crédito"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
