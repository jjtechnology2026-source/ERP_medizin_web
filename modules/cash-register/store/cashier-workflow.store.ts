import { create } from "zustand";
import type { CashierWorkflowState, CashierClosePhysicalCount } from "@/modules/cash-register/types/cashier.types";
import { cashierAccountantService } from "@/modules/cash-register/api/cashier-accountant.service";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { useCurrentOrderStore } from "@/modules/cash-register/store/current-order.store";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { resolveModoFacturacion } from "@/modules/auth/api/auth.services";
import { resolveNotaCreditoPaymentMethod } from "@/modules/facturas/lib/nota-credito-flow";
import fiscalPrinterClient from "@/modules/cash-register/api/fiscal-printer-client";
import { buildFiscalPayload } from "@/modules/cash-register/lib/fiscal-payload";
import { reconcileFiscalTotal } from "@/modules/cash-register/lib/money";
import { buildFallbackInvoice, facturacionRejected, type FallbackInvoice } from "@/modules/cash-register/lib/fiscal-fallback";
import { CAPABILITIES } from "@/modules/offline/lib/platform";
import { runOrderFallback } from "@/modules/cash-register/lib/fiscal-fallback-flow";
import { persistLocalSale, quoteBlockReasonForCart, issuedFiscalForCart, cartSignature, matchesControlNumber, type IssuedFiscalDocument } from "@/modules/cash-register/lib/local-sale-persist";
import { offlineSaleIntentService } from "@/modules/cash-register/api/offline-sale-intent.service";
import { printNoFiscalTicket } from "@/modules/cash-register/lib/pos80-print";
import { saleGateFromError, type SaleGateInfo } from "@/modules/cash-register/lib/sale-gate";
import { describeApiError } from "@/modules/core/lib/error-message";
import { sanitaryWarningMessage, type SubmitOrderResult } from "@/modules/offline/lib/order-response";
import {
  motivoCanalDe,
  resolveTerminalChannel,
  type ChannelDecision,
} from "@/modules/cash-register/lib/channel-detect";
import {
  resolveAuthorizedCajaId,
  describeSessionResolutionError,
  describeSessionBindingMismatch,
  decideSessionAutoOpen,
} from "@/modules/cash-register/lib/cash-session-binding";

// La deteccion de canal vive en `lib/channel-detect.ts` (`resolveTerminalChannel`):
// el store y el dialogo de pago usan el mismo seam real, sin duplicar la lista
// de dependencias del servicio fiscal ni de la POS80.

/** S25/A5: la venta la guardo el sidecar local y se sincronizara al volver la red. */
const OFFLINE_SAVED_MESSAGE = "La orden se guardó local. Se sincroniza cuando vuelva el internet.";

/**
 * E6: aviso de venta guardada local + aviso sanitario explicito (nombra producto
 * y lote) cuando el sidecar marco la venta con un lote vencido.
 */
function offlineSavedInfo(
  result?: Pick<SubmitOrderResult, "sanitaryIncident" | "warnings"> | null,
): string {
  const aviso = result === null || result === undefined ? null : sanitaryWarningMessage(result);
  return aviso === null ? OFFLINE_SAVED_MESSAGE : `${OFFLINE_SAVED_MESSAGE} ${aviso}`;
}

interface CashierWorkflowStore extends CashierWorkflowState {
  pharmacyId: string | undefined;
  currentRate: number;
  /**
   * Comprobantes fiscales ya emitidos, indexados por carrito. Mientras exista
   * uno para el carrito en curso, esa venta no puede volver a pedir un COO (ni
   * como venta ni como presupuesto). Es un mapa y no un slot unico porque el POS
   * cobra varios carritos: el comprobante de uno no puede borrarse al registrar
   * otro.
   */
  fiscalIssued: Record<string, IssuedFiscalDocument>;
  /** Comprobantes POS80 ya impresos, indexados por carrito (reintento sin reimprimir). */
  pos80Issued: Record<string, { invoice: FallbackInvoice; signature: string }>;
  /** Último rechazo del portero offline que la UI puede reintentar con confirmación/PIN. */
  pendingSaleGate: SaleGateInfo | null;
  load: (pharmacyId?: string) => Promise<void>;
  ensureSession: () => Promise<void>;
  selectCashBox: (id: string | null) => void;
  openSession: () => Promise<void>;
  registerSale: (
    saleType?: "local" | "digital",
    retry?: { confirmStockZero?: boolean; pin?: string },
  ) => Promise<{ facturacion: any; ordenId: string; offline?: boolean; fiscalFallback?: boolean; printError?: string } | null>;
  saveQuote: () => Promise<{ quoteNumber: string | null; ordenId: string; order: Record<string, any> } | null>;
  saveDeliveryNote: () => Promise<{ quoteNumber: string | null; ordenId: string; order: Record<string, any> } | null>;
  checkFiscalHealth: () => Promise<void>;
  requestCloseSession: (
    physicalCount: CashierClosePhysicalCount,
    options?: { observations?: string; openNewTurn?: boolean; nextCashierId?: string }
  ) => Promise<void>;
  issueCreditNote: (invoiceId: string, reason: string) => Promise<void>;
  clearMessages: () => void;
  setError: (msg: string | null) => void;
  setInfo: (msg: string | null) => void;
}

const initialState: CashierWorkflowState &
  Pick<CashierWorkflowStore, "currentRate" | "fiscalIssued" | "pos80Issued" | "pendingSaleGate"> = {
  isLoading: false,
  isSubmitting: false,
  isCashierRole: true,
  cashBoxes: [],
  activeSession: null,
  sessionInvoices: [],
  sessionTransactions: [],
  selectedCashBoxId: null,
  errorMessage: null,
  infoMessage: null,
  lastQuoteNumber: null,
  currentRate: 0,
  fiscalAvailable: null,
  fiscalIssued: {},
  pos80Issued: {},
  pendingSaleGate: null,
};

// Un solo intento de auto-apertura por montaje del POS: evita reintentos en
// cada `load()` cuando la caja no se puede abrir (inactiva, sin cajas, etc.).
let autoOpenAttempted = false;

/**
 * true si el comprobante con ese numero de control ya figura entre las facturas
 * de la sesion. Es la unica lectura con la que el POS decide NO reenviar una
 * venta cuya persistencia fallo.
 */
async function findIssuedInvoice(
  cashBoxId: string | undefined,
  control: string,
): Promise<boolean> {
  const facturas = await cashierAccountantService.fetchSessionInvoices(cashBoxId);
  return facturas.some((factura) => matchesControlNumber(factura.controlNumber, control));
}

/** carrito que se esta cobrando: ata el comprobante fiscal a su venta. */
function currentCart(): Record<string, any> | undefined {
  return useCurrentOrderStore.getState().getCurrentOrder();
}

/** comprobante emitido para el carrito en curso, si lo hay. */
function issuedForCurrentCart(
  issued: Record<string, IssuedFiscalDocument>,
): IssuedFiscalDocument | undefined {
  const id = currentCart()?.id;
  return id ? issued[String(id)] : undefined;
}

/**
 * El motivo del canal se renderiza con `describeApiError`, el mismo extractor
 * que usa la persistencia de la venta: un solo lugar decide que se lee del
 * cuerpo del error y que no, en vez de dos heuristicas que se desincronizan.
 */

export const useCashierWorkflowStore = create<CashierWorkflowStore>((set, get) => ({
  ...initialState,
  pharmacyId: undefined,

  load: async (pharmacyId?: string) => {
    const effectivePharmacyId = pharmacyId || get().pharmacyId;
    if (!effectivePharmacyId) {
      set({ isLoading: false, errorMessage: "No se pudo determinar la farmacia" });
      return;
    }

    set({ isLoading: true, errorMessage: null, pharmacyId: effectivePharmacyId });

    const rate = useCurrencyStore.getState().getEffectiveRate();
    set({ currentRate: rate });

    const assignedCaja = useAuthStore.getState().profile?.cajaId;

    // P2 cash-session-attribution: el terminal se ata a SU caja y nunca opera
    // sobre la sesión de otra. Fuente única: la caja asignada al agente
    // (`agents.cajaId`), que es lo único que el backend autoriza para un
    // `caja_id`. Derivarla de la sesión o de la selección era circular (B1): el
    // segundo `load()` de una cajera sin caja asignada mandaba un `caja_id` que
    // el backend rechaza con 403 y dejaba el terminal bloqueado sin poder vender.
    const boundCajaId = resolveAuthorizedCajaId(assignedCaja);

    let sessionResolutionError: string | null = null;

    const [cashBoxes, rawSession] = await Promise.all([
      (async () => {
        try {
          return await cashierAccountantService.fetchCashBoxes(effectivePharmacyId);
        } catch (e: any) {
          console.error("❌ [Store load] fetchCashBoxes failed:", e.response?.data || e.message);
          return [];
        }
      })(),
      (async () => {
        try {
          return await cashierAccountantService.fetchActiveSession(boundCajaId ?? undefined);
        } catch (e: any) {
          const bindingMessage = describeSessionResolutionError(e);
          if (bindingMessage) {
            // 409 (ambigüedad) o 403 (caja no asignada): ruidoso y sin
            // fallback a la búsqueda por usuario.
            sessionResolutionError = bindingMessage;
            console.error("❌ [Store load] fetchActiveSession binding rejected:", bindingMessage);
            return null;
          }
          console.error("❌ [Store load] fetchActiveSession failed:", e.response?.data || e.message);
          return null;
        }
      })(),
    ]);

    const resolvedSession = rawSession && (rawSession.id || rawSession.cashBoxId) ? rawSession : null;

    // Gate de atadura: si el backend devolvió una sesión de otra caja (o no hay
    // caja atada que la confirme), se rechaza explícitamente.
    const bindingMismatch = describeSessionBindingMismatch(resolvedSession, boundCajaId);
    const activeSession = bindingMismatch ? null : resolvedSession;

    let sessionInvoices: any[] = [];
    let sessionTransactions: any[] = [];

    if (activeSession && activeSession.approvalStatus === "approved") {
      const [inv, tx] = await Promise.all([
        (async () => {
          try {
            return await cashierAccountantService.fetchSessionInvoices(activeSession.cashBoxId);
          } catch (e: any) {
            console.error("❌ [Store load] fetchSessionInvoices failed:", e.response?.data || e.message);
            return [];
          }
        })(),
        (async () => {
          try {
            return await cashierAccountantService.fetchSessionTransactions(activeSession.cashBoxId);
          } catch (e: any) {
            console.error("❌ [Store load] fetchSessionTransactions failed:", e.response?.data || e.message);
            return [];
          }
        })(),
      ]);
      sessionInvoices = inv;
      sessionTransactions = tx;
    }

    set({
      isLoading: false,
      errorMessage: sessionResolutionError ?? bindingMismatch,
      cashBoxes,
      activeSession,
      sessionInvoices,
      sessionTransactions,
      selectedCashBoxId:
        activeSession?.cashBoxId ??
        (assignedCaja && cashBoxes.some((cb) => cb.id === assignedCaja)
          ? assignedCaja
          : cashBoxes[0]?.id) ??
        null,
    });
  },

  selectCashBox: (id) => set({ selectedCashBoxId: id }),

  openSession: async () => {
    const { selectedCashBoxId } = get();
    if (!selectedCashBoxId) {
      set({ errorMessage: "Selecciona una caja primero" });
      return;
    }
    set({ isSubmitting: true, errorMessage: null });
    try {
      await cashierAccountantService.openSession(selectedCashBoxId);
      set({
        isSubmitting: false,
        infoMessage: "Apertura enviada. Debe ser aprobada antes de cobrar.",
      });
      await get().load();
    } catch (error: any) {
      const mensaje = error.response?.data?.message || "Error al solicitar apertura de caja";
      console.error("❌ [openSession] Error:", mensaje);
      set({ isSubmitting: false, errorMessage: mensaje });
    }
  },

  /**
   * Abre la caja sola al entrar al POS cuando la caja del terminal es
   * inequívoca, para que la jornada arranque sin que el cajero tenga que abrir
   * nada ni esperar una aprobación. El backend aprueba la apertura del agente de
   * la farmacia, así que la sesión queda operativa de inmediato.
   *
   * Un solo intento por montaje: si falla (por ejemplo, la caja está inactiva),
   * no se reintenta en cada `load()` y la tarjeta de turno sigue ofreciendo el
   * botón manual.
   */
  ensureSession: async () => {
    const { activeSession, cashBoxes } = get();
    const assignedCaja = useAuthStore.getState().profile?.cajaId;
    const decision = decideSessionAutoOpen({
      hasActiveSession: Boolean(activeSession?.id),
      boundCajaId: resolveAuthorizedCajaId(assignedCaja),
      availableCajaIds: cashBoxes.map((cb) => cb.id),
      alreadyAttempted: autoOpenAttempted,
    });

    if (!decision.open) return;

    autoOpenAttempted = true;
    set({ isSubmitting: true });
    try {
      await cashierAccountantService.openSession(decision.cajaId);
      await get().load();
    } catch (error: any) {
      console.warn(
        "[ensureSession] no se pudo abrir la caja automáticamente:",
        error?.response?.data?.message || error?.message,
      );
    } finally {
      set({ isSubmitting: false });
    }
  },

  registerSale: async (
    saleType: "local" | "digital" = "local",
    retry?: { confirmStockZero?: boolean; pin?: string },
  ) => {
    set({ pendingSaleGate: null });
    const { activeSession } = get();
    if (!activeSession?.id) {
      set({ errorMessage: "No hay sesión de caja activa" });
      return null;
    }

    const profile = useAuthStore.getState().profile;
    if (!profile) {
      set({ errorMessage: "No hay perfil de usuario" });
      return null;
    }

    const header = {
      name: String(profile.pharmacyName || profile.name_group || profile.name || ""),
      rif: String(profile.rif || ""),
      address: String(profile.pharmacyAddress || ""),
      phone: String(profile.pharmacyPhone || ""),
    };

    // Modo de facturacion de la FARMACIA (`odd/tasks/modo-facturacion-simple.md`,
    // Spec S4): no se elige venta por venta. Manda sobre la deteccion de canal
    // (Spec S3), y el default de las sesiones que no traen el campo es el camino
    // que ya tenian (`resolveModoFacturacion`).
    const modoFacturacion = resolveModoFacturacion(profile);

    const order = useCurrentOrderStore.getState().buildModelOrder(profile);
    if (!order) {
      set({ errorMessage: "No hay productos en la orden" });
      return null;
    }
    if (retry?.confirmStockZero === true) order.confirmStockZero = true;
    if (typeof retry?.pin === "string" && retry.pin.trim() !== "") order.pin = retry.pin.trim();

    // S26/B2/D11: antes de imprimir ni cobrar, la terminal anota la intención de
    // venta en la base local. Si la base no puede escribir (modo solo lectura,
    // disco lleno) o hay un comprobante impreso sin reconciliar, la venta no se
    // cobra y no se imprime nada: el cajero ve el codigo y el mensaje del sidecar.
    const orderId = String(order.id);
    const intencion = await offlineSaleIntentService.open(orderId);
    if (!intencion.ok) {
      set({
        errorMessage:
          intencion.message ??
          "La terminal no puede guardar la venta: no se cobró ni se imprimió nada.",
      });
      return null;
    }
    // La intencion queda viva SOLO si el papel ya salio y la venta no se pudo
    // registrar (B2): es el caso que al arrancar hay que reconciliar. En
    // cualquier otro final (venta guardada, cancelada o sin imprimir) se limpia.
    let mantenerIntencion = false;

    set({ isSubmitting: true, errorMessage: null });

    // S25/A5: la venta guardada local del sidecar no es un fallo. Se rastrea el
    // marcador `offline` en el unico punto que llama al servicio para que el
    // aviso al cajero diga "guardada local" en todos los canales.
    let offlineSaved = false;
    let offlineResult: SubmitOrderResult | null = null;
    const submitOrderTracked = async (
      o: Record<string, any>,
      s: "local" | "digital",
      sesion: string,
    ) => {
      const resultado = await cashierAccountantService.submitOrder(o, s, sesion);

      if (resultado.offline === true && resultado.ordenId !== "") {
        offlineSaved = true;
        offlineResult = resultado;
      }

      return resultado;
    };
    try {
      // El canal de la terminal se DETECTA, no se configura: si el servicio
      // fiscal responde, el comprobante es fiscal; si no esta, sale por la
      // POS80. Ver `lib/channel-detect.ts` y
      // odd/tasks/canal-comprobante-por-caja.md (Specs S1-S3).
      //
      // Se resuelve una vez por venta y con lectura fresca: nunca se reusa el
      // valor de un chequeo anterior (Spec S5).
      let decisionPromise: Promise<ChannelDecision> | null = null;
      // `probeMachine: false`: el estado de la impresora es anticipacion, no una
      // condicion para cobrar. `printer/status` espera el lock del servicio
      // mientras hay una factura imprimiendose, y cortarlo por tiempo rechazaba
      // ventas legitimas sin intentarlas. El intento de facturar trae el motivo real.
      const decision = () =>
        (decisionPromise ??= resolveTerminalChannel({ probeMachine: false }));

      // Evidencia (Regla R8): la orden guarda con que canal salio y por que. No
      // es configuracion, es el unico rastro que permite responder despues
      // "cuantas ventas salieron por POS80 y por que" sin cuadrar el papel a mano.
      // Codigos cortos a proposito: el texto largo vive en `reason`, para la UI.
      const stampChannel = (chosen: ChannelDecision) => {
        order.canal = chosen.channel;
        // Cuatro estados y no tres: un servicio que CONTESTA mal (timeout, 500) no es lo
        // mismo que uno que no esta instalado —y confundirlos es lo que hacia que una venta
        // sin comprobante saliera por POS80 en silencio— ni que uno que nadie consulto
        // porque la farmacia declaro su modo. La traduccion vive en `motivoCanalDe`, con su
        // prueba: `servicio_ausente` es una ausencia comprobada o no es nada (F11).
        order.motivoCanal = motivoCanalDe(chosen.service);
      };

      /** Canal POS80: el ticket ES el documento. Sin papel no hay venta. */
      const runPos80Sale = async (chosen: ChannelDecision) => {
        if (!chosen.ready) {
          set({ isSubmitting: false, errorMessage: chosen.reason });
          return null;
        }
        stampChannel(chosen);
        const cart = currentCart();
        const cartKey = String(order.id);
        const firma = cart ? cartSignature(cart) : "";
        const emitida = get().pos80Issued[cartKey];
        const reutilizar = emitida !== undefined && emitida.signature === firma ? emitida.invoice : null;
        let reservada: FallbackInvoice | null = null;
        if (reutilizar === null && CAPABILITIES.offline) {
          try {
            const numeroControl = await cashierAccountantService.nextPos80ControlNumber();
            if (numeroControl !== null) {
              reservada = { ...buildFallbackInvoice(order as any), numeroControl };
            }
          } catch (error: any) {
            const motivo =
              error?.response?.data?.message ||
              describeApiError(error, "no se pudo obtener el correlativo POS80");
            set({
              isSubmitting: false,
              errorMessage: `No se pudo emitir el comprobante POS80: ${motivo}`,
            });
            return null;
          }
        }
        const pos80 = await runOrderFallback({
          header,
          order,
          initialResult: null,
          transportFailed: true,
          saleType,
          sessionId: activeSession.id,
          submitOrder: submitOrderTracked,
          print: printNoFiscalTicket,
          existingInvoice: reutilizar ?? reservada,
          alreadyPrinted: reutilizar !== null,
        });
        if (!pos80.printed) {
          // La orden NO se envio: `runOrderFallback` no registra sin papel, y
          // aca se informa el motivo concreto en vez de dar la venta por hecha.
          set({
            isSubmitting: false,
            errorMessage: `No se pudo imprimir el comprobante en la POS80: ${pos80.printError}. La venta no se registró.`,
          });
          return null;
        }
        if (reutilizar === null) {
          set({
            pos80Issued: {
              ...get().pos80Issued,
              [cartKey]: { invoice: pos80.invoice, signature: firma },
            },
          });
        }
        if (!pos80.persisted) {
          // El papel ya salio y el backend no registro la orden. Es la
          // direccion inversa de R6 y la mas cara: la venta existe en el papel
          // y no en el sistema. Reimprimir duplicaria el comprobante, asi que
          // se avisa y se para. La intencion queda viva (B2): al arrancar la
          // terminal bloquea ventas hasta reconciliar este comprobante.
          mantenerIntencion = true;
          set({
            isSubmitting: false,
            pendingSaleGate: pos80.persistGate ?? null,
            errorMessage: `El comprobante salió en la POS80 pero la venta no se pudo registrar: ${
              pos80.persistError ?? "error desconocido"
            }. No vuelvas a imprimir: verificá el listado de órdenes y registrala desde ahí.`,
          });
          return null;
        }
        const restantesPos80 = { ...get().pos80Issued };
        delete restantesPos80[cartKey];
        set({
          isSubmitting: false,
          errorMessage: null,
          pos80Issued: restantesPos80,
          infoMessage: offlineSaved
            ? offlineSavedInfo(offlineResult)
            : "Venta registrada con comprobante POS80",
        });
        if (!offlineSaved) await get().load();
        return pos80;
      };

      /**
       * Modo `simple`: la venta se envia y nada mas. Sin deteccion de canal, sin
       * `/health`, sin WebUSB y sin papel: no hay documento local que emitir
       * (Spec S3), y el comprobante contable lo escribe el backend (Spec S2).
       *
       * Va por la ruta de emision del backend (`insertorder`, `saleType
       * "digital"`): una venta `simple` no lleva numero de control local, y es
       * el unico contrato del backend que acepta una orden sin el
       * (`docs/migracion-typescript/apis-consumidas/ordenes.md:227`). Que no se
       * llame a TFHKA en ese modo lo decide el backend, no el POS.
       */
      const runSimpleSale = async () => {
        let simple: Awaited<ReturnType<typeof cashierAccountantService.submitOrder>> | null = null;
        try {
          simple = await cashierAccountantService.submitOrder(order, "digital", activeSession.id);
        } catch (error: any) {
          // Se informa el motivo REAL. Ni se inventa papel ni se prueba otro
          // canal: en este modo no hay ninguno.
          const motivo = describeApiError(error, "error desconocido");
          console.error("❌ [registerSale] Error en modo simple:", motivo);
          set({
            isSubmitting: false,
            pendingSaleGate: saleGateFromError(error),
            errorMessage: `No se pudo enviar la venta: ${motivo}. La orden pudo haberse registrado: verificá el listado de órdenes antes de reintentar.`,
          });
          return null;
        }

        if (!simple?.ordenId) {
          // Respondio sin orden: no hay evidencia de que la venta exista.
          set({
            isSubmitting: false,
            errorMessage:
              "El servidor respondió sin registrar la orden. No se pudo confirmar la venta: verificá el listado de órdenes antes de reintentar.",
          });
          return null;
        }

        // S25/A5: la venta se guardo local y se encolara al reconectar. No es un
        // error y tampoco se anuncia como emitida por el backend.
        if (simple.offline === true) {
          set({
            isSubmitting: false,
            errorMessage: null,
            infoMessage: offlineSavedInfo(simple),
          });
          return simple;
        }

        // La orden esta registrada. Si el backend ademas declara un fallo de
        // emision, se informa el motivo: nunca se da por emitido un comprobante
        // que el backend dice que no emitio.
        if (facturacionRejected(simple.facturacion)) {
          const motivo = describeApiError(
            simple.facturacion?.error,
            "el backend no devolvió el motivo",
          );
          await get().load();
          set({
            isSubmitting: false,
            errorMessage: `La venta quedó registrada, pero el backend no emitió el comprobante: ${motivo}.`,
          });
          return simple;
        }

        set({
          isSubmitting: false,
          infoMessage:
            "Venta registrada. La farmacia emite en modo simple: el comprobante lo genera el sistema, no se imprime papel.",
        });
        await get().load();
        return simple;
      };

      if (modoFacturacion === "simple") return await runSimpleSale();

      // Modo POS 80 declarado: el documento lo genera el sistema y lo imprime la caja
      // en la impresora no fiscal. No se consulta el servicio fiscal —su presencia no
      // cambia qué documento emite la farmacia— y la venta no cae al camino
      // fiscal/local, que es lo que haría sin esta rama.
      if (modoFacturacion === "pos80" && saleType === "local") {
        return await runPos80Sale(
          await resolveTerminalChannel({ declaredChannel: "pos80" }),
        );
      }

      if (saleType === "local") {
        // Si esta misma venta ya emitio su comprobante (el registro fallo y el
        // cajero vuelve a cobrar), NO se le pide otro a la fiscal: se reusa el
        // COO. Volver a imprimir aqui emitia un segundo comprobante fiscal.
        const cart = currentCart();
        const alreadyIssued = issuedFiscalForCart(get().fiscalIssued[String(order.id)], cart);

        // Con un comprobante ya emitido no se elige canal: ese papel fiscal
        // existe y hay que registrar ESA venta (Regla R6). Consultar el canal
        // aca podria mandar a POS80 una venta que ya tiene COO.
        if (!alreadyIssued) {
          const chosen = await decision();
          if (chosen.channel === "pos80") return await runPos80Sale(chosen);
          if (!chosen.ready) {
            // Servicio vivo y maquina muda: error, NUNCA POS80 (Spec S3).
            set({ isSubmitting: false, errorMessage: chosen.reason });
            return null;
          }
          stampChannel(chosen);
        } else {
          // El comprobante ya existe: el canal de esta venta ES el fiscal, sin
          // volver a preguntar (Regla R6).
          order.canal = "fiscal";
          order.motivoCanal = "comprobante_ya_emitido";
        }

        let controlNumber: string;
        let fiscalSerial: string | null;

        if (alreadyIssued) {
          controlNumber = alreadyIssued.control;
          fiscalSerial = alreadyIssued.serial;
        } else {
          const fiscalPayload = buildFiscalPayload(order);
          let fiscalResult: Awaited<ReturnType<typeof fiscalPrinterClient.createInvoice>> | null = null;
          try {
            fiscalResult = await fiscalPrinterClient.createInvoice(fiscalPayload);
          } catch (error: any) {
            const mensaje = describeApiError(error, "Error al procesar la venta");
            console.error("❌ [registerSale] Error fiscal local:", mensaje);
            // Servicio vivo y la maquina no emitio: error con el motivo a la
            // vista. NO se prueba la POS80 (Spec S3): cambiar de canal por un
            // fallo de la impresora es exactamente el fallback que se elimino.
            set({
              isSubmitting: false,
              errorMessage: `La máquina fiscal no emitió el comprobante: ${mensaje}. La venta no se registró.`,
            });
            return null;
          }
          // 200 sin numero de control: la fiscal no emitio COO. Tampoco es un
          // caso para POS80: el servicio esta vivo, la maquina no documento.
          if (!fiscalResult?.fiscal_number) {
            set({
              isSubmitting: false,
              errorMessage:
                "La máquina fiscal respondió sin número de control (no emitió el comprobante). La venta no se registró.",
            });
            return null;
          }

          const recon = reconcileFiscalTotal(fiscalResult.total, fiscalPayload.items);
          if (recon) {
            order.observaciones = order.observaciones ? `${order.observaciones} ${recon}` : recon;
          }
          controlNumber = fiscalResult.fiscal_number;
          fiscalSerial = fiscalResult.fiscal_serial ?? null;
        }

        order.numeroControlInterno = controlNumber;
        // Serial fiscal de la maquina: se guarda junto al numero de control para
        // poder conciliar el libro de ventas contra el papel. Nunca se inventa.
        order.serieFiscal = fiscalSerial;

        // Desde aca el comprobante existe en el papel: la venta se registra o se
        // reconcilia, pero nunca se "recupera" como presupuesto.
        set({
          fiscalIssued: {
            ...get().fiscalIssued,
            [String(order.id)]: {
              control: controlNumber,
              serial: fiscalSerial,
              orderId: String(order.id),
              signature: cartSignature(cart),
            },
          },
        });

        const persist = await persistLocalSale({
          order,
          saleType: "local",
          sessionId: activeSession.id,
          controlNumber,
          // Con reintento de portero (confirmación/PIN) sabemos que el sidecar
          // rechazó antes de escribir: no hace falta reconciliar contra el libro.
          reconcileFirst: Boolean(alreadyIssued) && retry === undefined,
          submitOrder: submitOrderTracked,
          findPersistedInvoice: (control) => findIssuedInvoice(activeSession.cashBoxId, control),
        });

        if (!persist.persisted) {
          const mensaje = persist.uncertainty
            ? `La máquina fiscal emitió el comprobante ${controlNumber}, pero no se pudo confirmar si la venta quedó registrada. Verifique el libro de ventas antes de reintentar: reintentar a ciegas duplica el comprobante.`
            : `La máquina fiscal emitió el comprobante ${controlNumber} y la venta no se pudo registrar: ${persist.error ?? "error desconocido"}. Verifique el libro de ventas antes de reintentar: la orden pudo guardarse igual.`;
          console.error("❌ [registerSale] Persistencia local fallida:", mensaje);
          // Comprobante impreso sin venta registrada (B2): la intencion queda viva
          // para que al arrancar la terminal pida reconciliarla.
          mantenerIntencion = true;
          set({ isSubmitting: false, pendingSaleGate: persist.gate ?? null, errorMessage: mensaje });
          return null;
        }

        // Solo se descarta el comprobante de ESTE carrito: los de otros carritos
        // siguen pendientes de registrar y no se pueden perder.
        const remaining = { ...get().fiscalIssued };
        delete remaining[String(order.id)];
        const ventaLocalResultado =
          persist.result?.offline === true ? persist.result : offlineResult;
        const ventaLocal = persist.result?.offline === true || offlineSaved;
        set({
          isSubmitting: false,
          fiscalIssued: remaining,
          ...(ventaLocal ? { errorMessage: null } : {}),
          infoMessage: ventaLocal
            ? offlineSavedInfo(ventaLocalResultado)
            : persist.reconciled
              ? "Venta registrada: el comprobante ya estaba en el libro"
              : "Venta procesada exitosamente",
        });
        if (ventaLocal) return persist.result;
        await get().load();
        return persist.result;
      }

      let result: Awaited<ReturnType<typeof cashierAccountantService.submitOrder>> | null = null;
      let transportFailed = false;
      let submitError: unknown = null;
      try {
        result = await cashierAccountantService.submitOrder(order, saleType, activeSession.id);
      } catch (error) {
        transportFailed = true;
        submitError = error;
        console.error(
          "❌ [registerSale] Error fiscal digital:",
          error instanceof Error ? error.message : "Error de transporte",
        );
      }

      // S25/A5: la respuesta 201 del sidecar significa venta guardada local, con
      // su id de orden. Mostrarla como fallo invitaba a cobrar dos veces.
      if (!transportFailed && result?.offline === true && result.ordenId !== "") {
        set({
          isSubmitting: false,
          errorMessage: null,
          infoMessage: offlineSavedInfo(result),
        });
        return result;
      }

      // Exito real del canal digital: respondio con numero de control.
      // El exito lo decide la ORDEN registrada, no la factura: en facturacion
      // digital la emision va desacoplada y la respuesta normal no la trae.
      if (!transportFailed && !facturacionRejected(result?.facturacion)) {
        set({ isSubmitting: false, infoMessage: "Venta procesada exitosamente" });
        await get().load();
        return result;
      }

      // Venta digital: el documento lo emite el BACKEND (`insertorder`), no una
      // impresora. Por eso aca no se consulta el canal ni se pide papel: exigir
      // la POS80 emparejada bloqueaba ventas digitales en farmacias que no
      // tienen impresora, que es justo el caso donde no hace falta ninguna.
      //
      // Tampoco hay fallback: imprimir por POS80 un comprobante no fiscal de una
      // venta que el backend facturo es el mismo defecto que la reimpresion
      // (R7). Si la emision falla, se informa con lo que paso.
      if (transportFailed || !result?.ordenId) {
        // Sin respuesta (o sin orden en la respuesta) no hay evidencia de nada:
        // se informa la duda y no se inventa un resultado.
        set({
          isSubmitting: false,
          pendingSaleGate: saleGateFromError(submitError),
          errorMessage:
            "No hubo respuesta del servidor al registrar la venta. La orden pudo haberse registrado: verificá el listado de órdenes antes de reintentar.",
        });
        return null;
      }

      // La orden SE registro: la venta existe. Lo que fallo es el comprobante.
      // El mensaje va DESPUES de `load()`: esa recarga resetea `errorMessage`.
      const motivoFiscal =
        result?.facturacion?.error ?? "el backend no devolvió el motivo";
      await get().load();
      set({
        isSubmitting: false,
        errorMessage: `La venta quedó registrada, pero el comprobante fiscal no se emitió: ${motivoFiscal}.`,
      });
      return result;
    } catch (error: any) {
      const mensaje = error.response?.data?.message || error.message || "Error al procesar la venta";
      console.error("❌ [registerSale] Error:", mensaje);
      set({
        isSubmitting: false,
        pendingSaleGate: saleGateFromError(error),
        errorMessage: mensaje,
      });
      return null;
    } finally {
      // S26/B2: la intencion se limpia en todo final que no sea "papel impreso
      // sin venta registrada". Es idempotente: si el sidecar ya la limpio al
      // persistir la venta, no hay nada que borrar.
      if (!mantenerIntencion) {
        await offlineSaleIntentService.clear(orderId);
      }
    }
  },

  saveQuote: async () => {
    // Una venta cuyo comprobante fiscal ya salio no puede guardarse como
    // presupuesto: al llamarla de nuevo a venta la fiscal emite un segundo COO.
    const blocked = quoteBlockReasonForCart(issuedForCurrentCart(get().fiscalIssued), currentCart());
    if (blocked) {
      set({ errorMessage: blocked });
      return null;
    }

    const { activeSession } = get();
    if (!activeSession?.id) {
      set({ errorMessage: "No hay sesión de caja activa" });
      return null;
    }

    const profile = useAuthStore.getState().profile;
    if (!profile) {
      set({ errorMessage: "No hay perfil de usuario" });
      return null;
    }

    // Cotización: sin pagos, sin stock, sin fiscal ni printer. El rate/totales
    // quedan congelados en el body (buildModelOrder con saleStatus="Quoted").
    const order = useCurrentOrderStore.getState().buildModelOrder(profile, "Quoted");
    if (!order) {
      set({ errorMessage: "No hay productos en la orden" });
      return null;
    }

    set({ isSubmitting: true, errorMessage: null });
    try {
      const result = await cashierAccountantService.submitQuote(order, activeSession.id);
      // La cotizacion YA escribio `orders:<id del carrito>`: se estrena id para
      // que cobrar este mismo carrito no choque con esa fila (el 500 que dejo
      // la venta 00030042 sin registrar con el papel ya impreso).
      useCurrentOrderStore.getState().renewOrderId();
      set({
        isSubmitting: false,
        lastQuoteNumber: result.quoteNumber,
        infoMessage: "Cotización guardada",
      });
      return { ...result, order };
    } catch (error: any) {
      const mensaje =
        error.response?.data?.error ||
        error.response?.data?.message ||
        error.message ||
        "Error al guardar la cotización";
      console.error("❌ [saveQuote] Error:", mensaje);
      set({ isSubmitting: false, errorMessage: mensaje });
      return null;
    }
  },

  saveDeliveryNote: async () => {
    // Igual que la cotizacion: con el comprobante fiscal ya emitido, sacar la
    // venta por nota de entrega la vuelve a facturar al convertirla a venta.
    const blockedNote = quoteBlockReasonForCart(issuedForCurrentCart(get().fiscalIssued), currentCart());
    if (blockedNote) {
      set({ errorMessage: blockedNote });
      return null;
    }

    const { activeSession } = get();
    if (!activeSession?.id) {
      set({ errorMessage: "No hay sesión de caja activa" });
      return null;
    }

    const profile = useAuthStore.getState().profile;
    if (!profile) {
      set({ errorMessage: "No hay perfil de usuario" });
      return null;
    }

    // Nota de entrega: sin pagos, sin stock, sin fiscal ni printer. El rate/totales
    // quedan congelados en el body (buildModelOrder con saleStatus="DeliveryNote").
    const order = useCurrentOrderStore.getState().buildModelOrder(profile, "DeliveryNote");
    if (!order) {
      set({ errorMessage: "No hay productos en la orden" });
      return null;
    }

    set({ isSubmitting: true, errorMessage: null });
    try {
      const result = await cashierAccountantService.submitDeliveryNote(order, activeSession.id);
      // Misma razon que la cotizacion: la nota de entrega ya ocupa ese id.
      useCurrentOrderStore.getState().renewOrderId();
      set({
        isSubmitting: false,
        lastQuoteNumber: result.quoteNumber,
        infoMessage: "Nota de entrega guardada",
      });
      return { ...result, order };
    } catch (error: any) {
      const mensaje =
        error.response?.data?.error ||
        error.response?.data?.message ||
        error.message ||
        "Error al guardar la nota de entrega";
      console.error("❌ [saveDeliveryNote] Error:", mensaje);
      set({ isSubmitting: false, errorMessage: mensaje });
      return null;
    }
  },

  checkFiscalHealth: async () => {
    try {
      const health = await fiscalPrinterClient.getHealth();
      set({ fiscalAvailable: health?.status === "ok" });
    } catch {
      set({ fiscalAvailable: false });
    }
  },

  requestCloseSession: async (physicalCount, options = {}) => {
    const { activeSession } = get();
    if (!activeSession) {
      set({ errorMessage: "No hay sesión activa" });
      return;
    }
    set({ isSubmitting: true, errorMessage: null });
    try {
      await cashierAccountantService.requestCloseSession({
        caja_id: activeSession.cashBoxId,
        sesion_caja_id: activeSession.id,
        conteo_fisico: physicalCount,
        observaciones: options.observations,
        abrir_nuevo_turno: options.openNewTurn ?? false,
        nuevo_cajero_id: options.nextCashierId,
      });
      set({
        isSubmitting: false,
        infoMessage: "Cierre solicitado exitosamente",
        activeSession: null,
      });
    } catch (error: any) {
      const mensaje = error.response?.data?.message || "Error al solicitar cierre";
      console.error("❌ [requestCloseSession] Error:", mensaje);
      set({ isSubmitting: false, errorMessage: mensaje });
    }
  },

  issueCreditNote: async (invoiceId, reason) => {
    const { activeSession } = get();
    if (!activeSession) return;
    set({ isSubmitting: true });
    try {
      const invoice = get().sessionInvoices.find((i) => i.id === invoiceId);
      if (!invoice) throw new Error("Factura no encontrada");

      // La NC devuelve el dinero por donde entro: hereda el metodo de la venta
      // que acredita. Mandarlo como EFECTIVO le restaba al cajon un monto que
      // nunca recibio y el arqueo no podia cuadrar.
      //
      // Si no se pueden leer los pagos NO se adivina: una nota de credito queda
      // escrita con el metodo equivocado y descuadra el cierre igual. Se corta.
      let transacciones: Parameters<typeof resolveNotaCreditoPaymentMethod>[0] = null;
      try {
        const detalle = await cashierAccountantService.fetchInvoiceDetail(invoiceId);
        transacciones = detalle.transacciones;
      } catch {
        set({
          isSubmitting: false,
          errorMessage:
            "No se pudieron leer los pagos de la factura. No se emitió la nota de crédito para no registrarla con un método de pago equivocado. Intente nuevamente.",
        });
        return;
      }
      const metodoPago = resolveNotaCreditoPaymentMethod(transacciones);
      if (metodoPago === null) {
        // Hay pagos pero ninguno reconocible: sin UI donde corregirlo, suponer
        // "Efectivo" descuadra el cajon. Mejor no emitir.
        set({
          isSubmitting: false,
          errorMessage:
            "No se pudo determinar el método de pago de esta factura. No se emitió la nota de crédito para no descuadrar la caja.",
        });
        return;
      }

      await cashierAccountantService.createCreditNote({
        factura_id: invoiceId,
        sesion_caja_id: activeSession.id,
        numero_control: cashierAccountantService.buildControlNumber("NC"),
        motivo: reason,
        tasa_cambio: invoice.exchangeRate || 1,
        detalles: invoice.lines.map((l) => ({
          detalle_factura_id: l.id,
          descripcion: l.description,
          cantidad: l.quantity,
          precio_unitario_ves: l.unitPriceVes,
          iva_porcentaje: l.vatPercentage,
        })),
        movimientos_caja: [{ moneda: "VES", monto_original: invoice.totalVes, metodo_pago: metodoPago }],
      });
      set({ isSubmitting: false, infoMessage: "Nota de crédito emitida" });
      await get().load();
    } catch (error: any) {
      const mensaje = error.response?.data?.message || "Error al emitir nota de crédito";
      set({ isSubmitting: false, errorMessage: mensaje });
    }
  },

  clearMessages: () => set({ errorMessage: null, infoMessage: null }),
  setError: (msg) => set({ errorMessage: msg }),
  setInfo: (msg) => set({ infoMessage: msg }),
}));
