"use client";
import { useState, useCallback, useEffect, useMemo, useRef, FormEvent } from "react";
import {
  HiOutlineXCircle,
  HiOutlineDocumentReport,
  HiOutlineExclamationCircle,
  HiOutlineReceiptRefund,
  HiOutlineOfficeBuilding,
} from "react-icons/hi";
import { fiscalZReportService } from "@/modules/cash-register/api/fiscal-z-report.service";
import fiscalPrinterClient from "@/modules/cash-register/api/fiscal-printer-client";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { resolveModoFacturacion } from "@/modules/auth/api/auth.services";
import { useCashierWorkflowStore } from "@/modules/cash-register/store/cashier-workflow.store";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import {
  caracasCalendarDate,
  maquinaDesdeReporte,
  readLastZPrint,
  recordBookRegistration,
  recordFallbackZ,
  recordLastZPrint,
  type ZPrintedIdentity,
} from "@/modules/cash-register/lib/fiscal-fallback";
import {
  buildZRegisterPayload,
  paymentLabel,
  printZReportFallback,
  zReportErrorMessage,
} from "@/modules/cash-register/lib/fiscal-fallback-flow";
import {
  avisoDeDiferenciaMaquina,
  avisoSinLecturaMaquina,
  buildZSummary,
  totalDelDiaZ,
} from "@/modules/cash-register/lib/z-report";
import { resolveTerminalChannel, type ChannelDecision } from "@/modules/cash-register/lib/channel-detect";
import { cierrePorModo } from "@/modules/cash-register/lib/z-report-mode";
import { printNoFiscalTicket, prepairPrinter } from "@/modules/cash-register/lib/pos80-print";
import { localDayStr } from "@/modules/core/utils/date";
import type { CreatedZReport } from "@/modules/cash-register/types/fiscal-z-report.types";

/**
 * Las dos operaciones del cierre, nunca encadenadas:
 * - "print": solo imprime el Z por el canal DETECTADO de esta terminal (maquina
 *   fiscal si el servicio responde; POS80 solo si el servicio no esta).
 * - "register": solo carga las ventas del dia en el libro de ventas.
 */
export type ZReportMode = "print" | "register";

interface ZReportDialogProps {
  onClose: () => void;
  mode: ZReportMode;
}

type ZStep =
  | "printing"
  | "printed"
  | "print_error"
  | "registering"
  | "result"
  | "error"
  | "form";

/**
 * Día fiscal que ofrece el formulario del Z: el día de **Caracas**, no el UTC.
 *
 * La fecha fiscal del Z es el día comercial del cierre, y el día comercial es
 * Caracas (UTC−4 fijo). Derivarla de `toISOString()` ofrecía **mañana** como día
 * fiscal entre las 20:00 y las 24:00 locales: el operador que abre el Z a las
 * 21:00 del 5 carga el libro bajo el 6. El backend imputa la fecha fiscal con el
 * mismo criterio (`business_date_label`), así que el default tiene que coincidir.
 */
function todayFiscalDate(): string {
  return localDayStr();
}

function formatMoney(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  return `Bs ${value.toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Deja constancia de que el libro del dia se cargo desde esta terminal. El aviso
 * de "ya se emitio un Z hoy" lee la fila que deja esta carga: sin esta marca
 * confundiria "el dia esta en el libro" con "el papel ya salio".
 */
function rememberBookRegistration(
  pharmacyId: string,
  report: Pick<CreatedZReport, "zNumber" | "fiscalDate">,
) {
  // La fecha fiscal es el dia calendario de Caracas, igual que el Z de la POS80:
  // un ISO en UTC a las 21:00 locales ya es el dia siguiente y guardaria la
  // carga del libro bajo la fecha equivocada.
  const fiscalDate =
    String(report.fiscalDate ?? "")
      .trim()
      .slice(0, 10) || caracasCalendarDate();
  recordBookRegistration({
    pharmacyId,
    fiscalDate,
    zNumber: Number.isInteger(report.zNumber) ? report.zNumber : null,
    registeredAt: new Date().toISOString(),
  });
}

export default function ZReportDialog({ onClose, mode }: ZReportDialogProps) {
  const profile = useAuthStore((s) => s.profile);
  const pharmacyId = profile?.pharmacyId || profile?.id_group || "";
  // El aviso de «sin lectura de la maquina» solo tiene sentido donde HAY maquina
  // (ver `avisoSinLecturaMaquina`). En simple / POS 80 / digital no existe por
  // diseno, y avisar en cada cierre de esas farmacias ensena al operador a ignorar
  // el aviso que si importa.
  const modoFacturacion = resolveModoFacturacion(profile);
  // Cómo cierra el día este modo: es lo que decide si hay papel y de dónde salen los
  // montos del libro. El modo lo declara la farmacia; no se detecta (S1-S9).
  const cierre = useMemo(() => cierrePorModo(modoFacturacion), [modoFacturacion]);
  const sessionInvoices = useCashierWorkflowStore((s) => s.sessionInvoices);
  // La caja que emite el cierre: el backend la usa para reclamar sus facturas sin
  // serie. La serie sigue mandando; esto cubre el resto.
  const sesionCajaId = useCashierWorkflowStore((s) => s.activeSession?.id ?? null);
  const sessionTransactions = useCashierWorkflowStore((s) => s.sessionTransactions);
  const { getEffectiveRate } = useCurrencyStore();
  const rate = getEffectiveRate();
  const header = useMemo(
    () => ({
      name: String(profile?.pharmacyName || profile?.name_group || profile?.name || ""),
      rif: String(profile?.rif || ""),
      address: String(profile?.pharmacyAddress || ""),
      phone: String(profile?.pharmacyPhone || ""),
    }),
    [profile],
  );
  // Desglose por metodo de pago, YA en Bs (amountVes viene convertido de la BD).
  const paymentBreakdown = useMemo(() => {
    const map = new Map<string, number>();
    const tx = (sessionTransactions || []) as Array<{
      type?: string;
      paymentMethod?: string;
      amountVes?: number;
    }>;
    for (const t of tx) {
      if (t.type !== "sale") continue;
      const label = paymentLabel(t.paymentMethod);
      map.set(label, (map.get(label) ?? 0) + (Number(t.amountVes) || 0));
    }
    return [...map.entries()].map(([label, amount]) => ({ label, amount }));
  }, [sessionTransactions]);

  // Devoluciones (notas de credito) por metodo, en Bs.
  const deviationsByMethod = useMemo(() => {
    const map = new Map<string, number>();
    const tx = (sessionTransactions || []) as Array<{
      type?: string;
      paymentMethod?: string;
      amountVes?: number;
    }>;
    for (const t of tx) {
      if (t.type !== "devolucion" && t.type !== "refund") continue;
      const label = paymentLabel(t.paymentMethod);
      map.set(label, (map.get(label) ?? 0) + (Number(t.amountVes) || 0));
    }
    return [...map.entries()].map(([label, amount]) => ({ label, amount }));
  }, [sessionTransactions]);

  // Cuadre del Z: bruto (facturas) vs cobros por metodo − devoluciones.
  const zSummary = useMemo(() => {
    const invoicedTotalVes = (sessionInvoices || []).reduce(
      (sum, inv) => sum + (Number((inv as { totalVes?: number }).totalVes) || 0),
      0,
    );
    return buildZSummary({ invoicedTotalVes, salesByMethod: paymentBreakdown, deviationsByMethod });
  }, [sessionInvoices, paymentBreakdown, deviationsByMethod]);

  const [step, setStep] = useState<ZStep>(
    // Un modo que no imprime arranca registrando: no hay papel que esperar, y el
    // cierre no puede quedar detenido en una impresora que este modo no usa.
    mode === "print" && cierre.imprime ? "printing" : "registering",
  );
  const [printedVia, setPrintedVia] = useState<ZPrintedIdentity["via"] | null>(null);
  // Identidad del ultimo Z impreso: lo que la maquina devolvio (o lo que salio
  // en la POS80). Es lo que despues reusa el registro, para que el Z del libro
  // coincida con el ticket fisico.
  const [lastPrint, setLastPrint] = useState<ZPrintedIdentity | null>(null);
  const [report, setReport] = useState<CreatedZReport | null>(null);
  // Diferencia entre las órdenes y la máquina fiscal (regla E). Se calcula del Z ya
  // registrado: si no hay segunda lectura, no hay aviso.
  const avisoMaquina = useMemo(() => avisoDeDiferenciaMaquina(report), [report]);
  // Cuánto se vendió en el día. Qué significa `total_sales` depende del modo: en
  // `fiscal` es sólo el bloque fiscal y el día se arma sumando los dos bloques; en
  // `simple` / `pos80` / `digital` el backend ya declara todos los documentos del día
  // ahí y `non_fiscal_sales` es información, así que sumarlo contaba el día dos veces
  // (`odd/tasks/z-report-modos-sin-maquina.md`).
  const totalDelDia = useMemo(() => totalDelDiaZ(report ?? {}, modoFacturacion), [report, modoFacturacion]);
  const [errorMessage, setErrorMessage] = useState("");
  // El backend dice si el cierre quedó sin la lectura de la máquina: la caja tiene
  // que saberlo, porque ese Z no se puede comparar contra la máquina.
  const [sinLecturaMaquina, setSinLecturaMaquina] = useState(false);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);
  // Canal DETECTADO de la terminal para este cierre (no se configura). El Z no
  // cambia de canal por un fallo: si el servicio esta vivo y la maquina falla,
  // el cierre se informa y no se inventa un Z de POS80 (Reglas R2 y R7).
  const [channel, setChannel] = useState<ChannelDecision["channel"] | null>(null);
  const [channelReason, setChannelReason] = useState("");
  // El Z lee del store de la sesion: hay que cargarla aca mismo, porque este
  // dialogo tambien se abre desde Configuracion (sin pasar por la caja).
  const loadSession = useCashierWorkflowStore((s) => s.load);
  const [dataLoaded, setDataLoaded] = useState(false);
  const startedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadSession(pharmacyId || undefined);
      } finally {
        if (!cancelled) setDataLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSession, pharmacyId]);

  // --- Operacion 1: imprimir el Z (no registra nada) ---

  const rememberPrint = useCallback((identity: ZPrintedIdentity) => {
    recordLastZPrint(identity);
    setLastPrint(identity);
    setPrintedVia(identity.via);
  }, []);

  // El canal se resuelve con una lectura FRESCA antes de decidir (Regla R1):
  // el valor de un chequeo anterior no decide este cierre.
  const resolveChannel = useCallback(async () => {
    // Un modo que declara su papel no pregunta por el servicio fiscal: la farmacia ya
    // eligió con qué emite (mismo criterio que la venta). `null` deja la detección de
    // siempre, que es lo que `fiscal` necesita.
    const decision = await resolveTerminalChannel(
      cierre.canalDeclarado ? { declaredChannel: cierre.canalDeclarado } : {},
    );
    setChannel(decision.channel);
    setChannelReason(decision.reason);
    return decision;
  }, [cierre.canalDeclarado]);

  const printOnFiscalMachine = useCallback(async () => {
    setPrintedVia("fiscal");
    setPrintError(null);
    setStep("printing");
    try {
      const res = await fiscalPrinterClient.reportZ();
      if (!res?.printed) {
        setPrintError(
          res?.print_error?.trim() || "La máquina fiscal no confirmó la impresión del reporte Z.",
        );
        setStep("print_error");
        return;
      }
      // La maquina puede no devolver Nº Z ni serial: quedan en null y el
      // registro los deriva despues desde las facturas del dia.
      const identity: ZPrintedIdentity = {
        pharmacyId,
        zNumber: res.z_number ?? null,
        fiscalSerial: res.fiscal_serial ?? null,
        // La lectura de la máquina viaja con la identidad: es la única forma de
        // que el backend pueda comparar máquina contra sistema en este cierre.
        maquina: maquinaDesdeReporte(res.report),
        via: "fiscal",
        printedAt: new Date().toISOString(),
      };
      rememberPrint(identity);

      // La lectura sube al backend AHORA, no al cerrar: así el cierre la reusa
      // aunque se registre desde otra terminal o al día siguiente, sin depender
      // del localStorage de este navegador. Si falla, el papel ya salió: se avisa
      // y el cierre se registra con lo que haya (el backend responde
      // `maquina_presente: false` en ese caso).
      if (identity.maquina) {
        const captura = await fiscalZReportService.guardarCapturaZMaquina(pharmacyId, {
          fiscal_date: caracasCalendarDate(),
          z_number_maquina: identity.zNumber ?? undefined,
          fiscal_serial: identity.fiscalSerial ?? undefined,
          sesion_caja_id: sesionCajaId ?? undefined,
          maquina: identity.maquina,
        });
        if (!captura.success) {
          console.warn(
            `No se pudo subir la lectura del Z de la máquina: ${captura.message}`,
          );
        }
      }
      setStep("printed");
    } catch (e) {
      setPrintError(
        e instanceof Error && e.message
          ? e.message
          : "No se pudo contactar la máquina fiscal.",
      );
      setStep("print_error");
    }
  }, [pharmacyId, rememberPrint, sesionCajaId]);

  // POS80: solo el canal POS80 (servicio fiscal ausente) imprime el cierre aca.
  // Es una DECISION, no una caida: el helper recibe el canal detectado y se
  // niega a sacar un Z por la POS80 con el servicio fiscal vivo (Regla R7).
  const printOnPos80 = useCallback(async (detected: ChannelDecision) => {
    setPrintedVia("pos80");
    setPrintError(null);
    setStep("printing");
    await prepairPrinter();
    const outcome = await printZReportFallback({
      header,
      pharmacyId,
      sessionInvoices,
      paymentBreakdown: zSummary.payments,
      deviations: deviationsByMethod,
      netTotal: zSummary.netTotal,
      reconciliation: zSummary.reconciliation,
      rate,
      channel: detected,
      print: printNoFiscalTicket,
    });
    if (!outcome.printed) {
      setPrintError(outcome.error || "No se pudo imprimir el reporte Z en la POS80.");
      setStep("print_error");
      return;
    }
    rememberPrint({
      pharmacyId,
      zNumber: outcome.fallback.z_number,
      fiscalSerial: outcome.fallback.fiscal_serial,
      // La POS80 no es la máquina fiscal: no hay lectura que comparar.
      maquina: null,
      via: "pos80",
      printedAt: new Date().toISOString(),
    });
    setStep("printed");
  }, [
    header,
    pharmacyId,
    sessionInvoices,
    zSummary,
    deviationsByMethod,
    rate,
    rememberPrint,
  ]);

  // Punto unico de decision: primero se detecta el canal y recien despues se
  // elige como se imprime el cierre. No hay camino "probar una y caer a la otra".
  const printByChannel = useCallback(async () => {
    setPrintedVia(null);
    setPrintError(null);
    setStep("printing");
    const decision = await resolveChannel();
    if (decision.channel === "pos80") {
      await printOnPos80(decision);
      return;
    }
    await printOnFiscalMachine();
  }, [resolveChannel, printOnPos80, printOnFiscalMachine]);

  // --- Registro del cierre: no imprime. Sirve para cargar un Z que ya salió en papel o
  // para reparar un libro que quedó pendiente; el botón de imprimir registra solo. ---

  const register = useCallback(async () => {
    if (!pharmacyId) {
      setErrorMessage("No se pudo resolver la farmacia.");
      setErrorDetails(null);
      setStep("error");
      return;
    }
    // Identidad capturada por la ultima impresion de esta farmacia, SOLO si es de
    // hoy: reusar el serial de un cierre de ayer convertia una carga del libro en
    // un Z de maquina con el numero y el serial viejos.
    //
    // Un modo que no imprime no reusa identidad de impresion ninguna: un cierre
    // simple que hoy no imprimio no puede viajar como Z de maquina por una captura
    // guardada antes de cambiar de modo. Sin captura, el alta deduce `libro`.
    const captureGuardada = cierre.imprime ? readLastZPrint(pharmacyId) : null;
    const captured =
      captureGuardada?.printedAt &&
      caracasCalendarDate(new Date(captureGuardada.printedAt)) === caracasCalendarDate()
        ? captureGuardada
        : null;
    setLastPrint(captured);
    setErrorMessage("");
    setErrorDetails(null);
    setStep("registering");

    const result = await fiscalZReportService.createZReport(
      pharmacyId,
      buildZRegisterPayload({ ...captured, sesionCajaId }),
    );

    if (!result.success || !result.report) {
      setErrorMessage(zReportErrorMessage(result));
      setErrorDetails(result.details);
      setStep("error");
      return;
    }

    // El historial marca con "POS80" el Z cuyo papel salio por la POS80.
    if (captured?.via === "pos80") {
      recordFallbackZ({
        pharmacyId,
        fiscalDate: result.report.fiscalDate,
        zNumber: result.report.zNumber,
      });
    }

    rememberBookRegistration(pharmacyId, result.report);
    setReport(result.report);
    setSinLecturaMaquina(
      avisoSinLecturaMaquina(result.maquinaPresente, modoFacturacion),
    );
    setStep("result");
  }, [pharmacyId, modoFacturacion, cierre.imprime, sesionCajaId]);

  // S25: un solo botón. Si el papel salió, el cierre se registra solo —el operador no
  // tiene que apretar otro botón para que el libro exista— y el estado del libro decide
  // si la pantalla puede decir «listo».
  const registroAutomatico = useRef(false);
  useEffect(() => {
    if (step !== "printed" || registroAutomatico.current) return;
    registroAutomatico.current = true;
    void register();
  }, [step, register]);

  // Arranque unico: imprimir o registrar, nunca las dos cosas.
  useEffect(() => {
    if (!dataLoaded || startedRef.current) return;
    startedRef.current = true;
    const start = async () => {
      // Ceder el turno: el arranque no puede ser un setState sincrono del efecto.
      await Promise.resolve();
      // Un modo que no imprime registra directo: el libro se arma con los datos del
      // sistema, asi que no hay papel que esperar y ningun error de impresora puede
      // dejar el Z sin registrar (S1, S2, S9).
      if (mode === "print" && cierre.imprime) {
        // El canal manda: sin servicio fiscal el Z sale por la POS80, y con el
        // servicio vivo sale por la maquina fiscal. Un fallo de la maquina es
        // error con motivo, nunca un Z de POS80 (Regla R7).
        await printByChannel();
        return;
      }
      await register();
    };
    void start();
  }, [dataLoaded, mode, cierre.imprime, printByChannel, register]);

  const [zNumber, setZNumber] = useState("");
  // Montos tal como los imprime el ticket: es la lectura de la máquina cuando el
  // servicio fiscal no la devolvió. Con esto el libro se arma con el Z, no con los
  // documentos (S20/S28).
  const [totalVentas, setTotalVentas] = useState("");
  const [ventasExentas, setVentasExentas] = useState("");
  const [baseImponible, setBaseImponible] = useState("");
  const [ivaMonto, setIvaMonto] = useState("");
  const [ncCantidad, setNcCantidad] = useState("");
  const [ncUltimo, setNcUltimo] = useState("");
  const [ncTotal, setNcTotal] = useState("");
  const [ndTotal, setNdTotal] = useState("");
  const [fiscalSerial, setFiscalSerial] = useState("");
  const [fiscalDate, setFiscalDate] = useState(todayFiscalDate());
  const [invoiceCount, setInvoiceCount] = useState("");
  const [docFrom, setDocFrom] = useState("");
  const [docTo, setDocTo] = useState("");

  const validate = useCallback((): string | null => {
    if (!pharmacyId) return "No se pudo resolver la farmacia.";
    const z = Number(zNumber);
    if (!Number.isInteger(z) || z <= 0) return "El Nº Z debe ser un entero mayor a 0.";
    if (!fiscalSerial.trim()) return "El serial fiscal es obligatorio.";
    // El rango es opcional: el sistema lo deriva de las facturas del período. Se pide
    // sólo cuando el papel lo dice y el operador quiere declararlo (S32/S33).
    if (invoiceCount.trim() !== "") {
      const count = Number(invoiceCount);
      if (!Number.isInteger(count) || count < 0) {
        return "La cantidad de facturas debe ser un entero ≥ 0.";
      }
    }
    if (docFrom.trim() !== "" && docTo.trim() === "") {
      return "Si declarás el documento inicial, falta el final.";
    }
    if (docTo.trim() !== "" && docFrom.trim() === "") {
      return "Si declarás el documento final, falta el inicial.";
    }
    if (fiscalDate && !/^\d{4}-\d{2}-\d{2}$/.test(fiscalDate)) {
      return "La fecha fiscal debe tener formato YYYY-MM-DD.";
    }
    // Los montos del ticket, si se cargan, tienen que cerrar entre sí: un Z que no
    // cuadra consigo mismo no puede entrar al libro.
    const monto = (valor: string) => {
      if (valor.trim() === "") return null;
      const numero = Number(valor.replace(",", "."));
      return Number.isFinite(numero) ? numero : NaN;
    };
    const total = monto(totalVentas);
    const exento = monto(ventasExentas) ?? 0;
    const base = monto(baseImponible) ?? 0;
    const iva = monto(ivaMonto) ?? 0;
    for (const [nombre, valor] of [
      ["total de ventas", total],
      ["ventas exentas", monto(ventasExentas)],
      ["base imponible", monto(baseImponible)],
      ["IVA", monto(ivaMonto)],
      ["total de notas de crédito", monto(ncTotal)],
      ["total de notas de débito", monto(ndTotal)],
    ] as const) {
      if (valor !== null && Number.isNaN(valor)) return `El ${nombre} no es un número válido.`;
      if (valor !== null && valor < 0) return `El ${nombre} no puede ser negativo.`;
    }
    if (total !== null && Math.abs(exento + base + iva - total) > 0.01) {
      return `Los montos del ticket no cierran: exento ${exento.toFixed(2)} + base ${base.toFixed(2)} + IVA ${iva.toFixed(2)} no da el total ${total.toFixed(2)}.`;
    }
    return null;
  }, [pharmacyId, zNumber, fiscalSerial, invoiceCount, docFrom, docTo, fiscalDate]);

  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      setFormError(null);

      const validationError = validate();
      if (validationError) {
        setFormError(validationError);
        return;
      }

      setStep("registering");

      // Registrar el papel más tarde es identidad, no una segunda contabilidad: se
      // manda el Nº de Z, la serie y la fecha. `invoices` sólo viaja si el operador lo
      // declaró, porque mandarlo siempre sobreescribe el rango real del período.
      const rangoDeclarado = docFrom.trim() !== "" && docTo.trim() !== "";
      // El papel es la lectura de la máquina: se manda como tal para que el libro se
      // arme con el Z y no con los documentos.
      const numero = (valor: string) => {
        const limpio = valor.trim();
        if (limpio === "") return undefined;
        const n = Number(limpio.replace(",", "."));
        return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
      };
      const total = numero(totalVentas);
      const ncTotalNum = numero(ncTotal);
      const ncCantidadNum = numero(ncCantidad);
      const ndTotalNum = numero(ndTotal);
      const maquina =
        total === undefined
          ? undefined
          : {
              total,
              exento: numero(ventasExentas) ?? 0,
              base: numero(baseImponible) ?? 0,
              iva: numero(ivaMonto) ?? 0,
              ...(rangoDeclarado ? { doc_from: docFrom.trim(), doc_to: docTo.trim() } : {}),
              detalle: {
                ...(ncTotalNum !== undefined ? { nc_total: ncTotalNum } : {}),
                ...(ncCantidadNum !== undefined ? { nc_documentos: ncCantidadNum } : {}),
                ...(numero(ncUltimo) !== undefined
                  ? { ultima_nota_credito: numero(ncUltimo) }
                  : {}),
                ...(ndTotalNum !== undefined ? { nd_total: ndTotalNum } : {}),
              },
            };
      const payload = {
        z_number: Number(zNumber),
        fiscal_serial: fiscalSerial.trim(),
        ...(rangoDeclarado
          ? {
              invoices: {
                count: invoiceCount.trim() === "" ? 0 : Number(invoiceCount),
                doc_from: docFrom.trim(),
                doc_to: docTo.trim(),
              },
            }
          : {}),
        ...(fiscalDate.trim() ? { fiscal_date: fiscalDate.trim() } : {}),
        ...(maquina ? { maquina } : {}),
      };

      const result = await fiscalZReportService.createZReport(pharmacyId, payload);

      if (!result.success || !result.report) {
        setErrorMessage(zReportErrorMessage(result));
        setErrorDetails(result.details);
        setStep("error");
        return;
      }

      rememberBookRegistration(pharmacyId, result.report);
      setReport(result.report);
      setSinLecturaMaquina(
        avisoSinLecturaMaquina(result.maquinaPresente, modoFacturacion),
      );
      setStep("result");
    },
    [
      validate,
      zNumber,
      fiscalSerial,
      invoiceCount,
      docFrom,
      docTo,
      fiscalDate,
      pharmacyId,
      modoFacturacion,
    ]
  );

  const inputClass =
    "w-full p-4 bg-[#E9E9E9] border-none rounded-2xl focus:bg-white focus:ring-4 focus:ring-blue-100 outline-none transition-all text-sm font-bold text-slate-700 max-lg:text-base";
  const labelClass =
    "text-[11px] font-black text-slate-800 uppercase tracking-widest ml-1";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-xl max-h-[90vh] max-lg:overflow-x-hidden overflow-y-auto">
        <div className="sticky top-0 bg-white z-10 flex items-center justify-between gap-2 p-6 border-b border-slate-100 max-lg:px-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="shrink-0 p-2.5 bg-slate-900 text-white rounded-2xl">
              <HiOutlineDocumentReport size={22} />
            </div>
            <div className="min-w-0">
              <h2 className="text-xl font-black text-slate-800 tracking-tight">
                {!cierre.imprime ? "Reporte Z" : mode === "print" ? "Imprimir reporte Z" : "Registrar en libro de ventas"}
              </h2>
              <p className="text-xs font-bold text-slate-400">
                {mode === "register" ? "Solo registra el Z. No imprime nada." : cierre.descripcion}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 p-2 hover:bg-slate-100 rounded-xl transition-colors max-lg:min-h-11 max-lg:min-w-11"
            aria-label="Cerrar"
          >
            <HiOutlineXCircle size={22} className="text-slate-400" />
          </button>
        </div>

        {step === "printing" && (
          <div className="p-10 flex flex-col items-center gap-4 text-center max-lg:p-6">
            <div className="animate-spin rounded-full h-10 w-10 border-4 border-slate-900 border-t-transparent" />
            <p className="text-sm font-bold text-slate-600">
              {printedVia === "pos80"
                ? "Imprimiendo reporte Z en la POS80..."
                : "Imprimiendo reporte Z en la máquina fiscal..."}
            </p>
            <p className="text-[11px] font-bold text-slate-400 max-w-sm">
              Al terminar, el cierre se registra solo: se guarda la lectura de la máquina y con
              eso se arma el libro de venta. La sesión de caja sigue abierta.
            </p>
          </div>
        )}

        {step === "print_error" && (
          <div className="p-8 flex flex-col items-center gap-6 text-center max-lg:p-6">
            <div className="p-5 bg-red-50 rounded-full text-red-500">
              <HiOutlineXCircle size={48} />
            </div>
            <div>
              <p className="text-lg font-bold text-slate-800 mb-2">El reporte Z no salió</p>
              <p className="text-sm text-slate-500 max-w-md">{printError}</p>
              {channelReason && (
                <p className="text-[11px] font-bold text-slate-400 max-w-md mt-2">
                  {channelReason}
                </p>
              )}
            </div>
            {channel === "fiscal" && (
              <p className="text-[11px] font-bold text-amber-800 bg-amber-50 rounded-xl px-4 py-3 max-w-md">
                El servicio fiscal está activo en esta terminal: el cierre tiene que salir por la
                máquina fiscal y no se imprime por la POS80. No quedó ningún Z emitido.
              </p>
            )}
            {channel === "pos80" && (
              <p className="text-[11px] font-bold text-slate-500 bg-slate-50 rounded-xl px-4 py-3 max-w-md">
                {cierre.canalDeclarado === "pos80"
                  ? "El cierre sale por la POS-58 porque es el modo de facturación de la farmacia."
                  : "El servicio fiscal no está en esta terminal: el cierre sale por la POS80."}
              </p>
            )}
            <div className="flex flex-wrap justify-center gap-3">
              <button
                type="button"
                onClick={() => void (cierre.imprime ? printByChannel() : register())}
                className="px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all"
              >
                {!cierre.imprime
                  ? "Registrar el cierre"
                  : channel === "pos80"
                    ? "Reintentar en la POS80"
                    : "Reintentar en la máquina fiscal"}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-6 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-sm transition-all"
              >
                Cerrar
              </button>
            </div>
            <p className="text-[11px] font-bold text-slate-400 max-w-md">
              {cierre.imprime
                ? "Al reintentar se vuelve a detectar el canal de esta terminal. Imprimir el Z tampoco lo registra en el libro de ventas."
                : "Al reintentar se registra el cierre con los datos del sistema, sin imprimir nada."}
            </p>
          </div>
        )}

        {step === "printed" && (
          <div className="p-6 space-y-5 max-lg:px-4">
            <div className="bg-emerald-50 border border-emerald-100 rounded-2xl p-4 text-center">
              <p className="text-sm font-black text-emerald-700">Reporte Z impreso</p>
              <p className="text-xs font-bold text-emerald-600/80 mt-1">
                {lastPrint?.zNumber ? `Z #${lastPrint.zNumber}` : "Z # no informado"} ·{" "}
                {lastPrint?.fiscalSerial || "serial no informado"}
              </p>
              <p className="text-[11px] font-bold text-emerald-600/70 mt-1">
                {printedVia === "pos80"
                  ? cierre.canalDeclarado === "pos80"
                    ? "Salió por la POS-58, como manda el modo de facturación de la farmacia."
                    : "Salió por la POS80: el servicio fiscal no está en esta terminal."
                  : "Salió por la máquina fiscal."}
              </p>
            </div>

            <div className="bg-amber-50 border border-amber-100 rounded-2xl p-4">
              <p className="text-xs font-black text-amber-600 uppercase tracking-wider">
                El registro quedó incompleto
              </p>
              <p className="text-[11px] font-medium text-amber-800/80 leading-relaxed mt-1">
                El reporte Z se imprimió, así que el cierre existe aunque el registro haya
                fallado. Volvé a registrarlo —el sistema devuelve el mismo cierre y reconstruye su
                libro— o cargalo con «registrar solo en el libro de ventas», desde la confirmación del
                botón «Reporte Z», con el Nº de Z del papel.
              </p>
              {!lastPrint?.zNumber && !lastPrint?.fiscalSerial && (
                <p className="text-[11px] font-medium text-amber-800/80 leading-relaxed mt-2">
                  La impresión no devolvió el Nº Z ni el serial: el registro los derivará de las
                  facturas del día.
                </p>
              )}
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={onClose}
                className="px-8 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all shadow-lg"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}

        {step === "form" && (
          <form onSubmit={handleSubmit} className="p-6 space-y-5 max-lg:px-4">
            <div className="flex gap-3 px-4 py-3 bg-amber-50 rounded-2xl border border-amber-100">
              <HiOutlineExclamationCircle className="text-amber-500 shrink-0 mt-0.5" size={18} />
              <p className="text-amber-800/80 text-[11px] font-medium leading-relaxed">
                Primero cierra / imprime el Z en la máquina fiscal. Después cargá acá lo que
                dice el ticket: Nº Z, serial y los montos. Con esos montos el libro se arma
                con el Z; si los dejás vacíos, se arma con las facturas del período.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <label className={labelClass}>
                  Nº Z <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={zNumber}
                  onChange={(e) => setZNumber(e.target.value)}
                  placeholder="128"
                  className={inputClass}
                  required
                />
              </div>
              <div className="flex flex-col gap-2">
                <label className={labelClass}>
                  Serial fiscal <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={fiscalSerial}
                  onChange={(e) => setFiscalSerial(e.target.value)}
                  placeholder="Z1F1234567"
                  className={inputClass}
                  required
                />
              </div>
            </div>

            <div className="rounded-2xl border border-slate-100 bg-slate-50/60 p-4 space-y-4">
              <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
                Montos del ticket Z
              </p>
              <p className="text-[10px] font-bold text-slate-400 -mt-2">
                Es la lectura de la máquina. Con esto el libro se arma con el Z; si se deja
                vacío, se arma con las facturas del período.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Total de ventas</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={totalVentas}
                    onChange={(e) => setTotalVentas(e.target.value)}
                    placeholder="1160.00"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Ventas exentas</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={ventasExentas}
                    onChange={(e) => setVentasExentas(e.target.value)}
                    placeholder="0.00"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Base imponible</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={baseImponible}
                    onChange={(e) => setBaseImponible(e.target.value)}
                    placeholder="1000.00"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>IVA</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={ivaMonto}
                    onChange={(e) => setIvaMonto(e.target.value)}
                    placeholder="160.00"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Notas de crédito (cantidad)</label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={ncCantidad}
                    onChange={(e) => setNcCantidad(e.target.value)}
                    placeholder="0"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Notas de crédito (Nº de la última)</label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={ncUltimo}
                    onChange={(e) => setNcUltimo(e.target.value)}
                    placeholder="935"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Notas de crédito (total)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={ncTotal}
                    onChange={(e) => setNcTotal(e.target.value)}
                    placeholder="0.00"
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className={labelClass}>Notas de débito (total)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={ndTotal}
                    onChange={(e) => setNdTotal(e.target.value)}
                    placeholder="0.00"
                    className={inputClass}
                  />
                </div>
              </div>
              <p className="text-[10px] font-bold text-slate-400">
                Exento + base + IVA tiene que dar el total. El total de ventas del ticket{" "}
                <span className="font-black">ya incluye las notas de crédito</span>: cargalas en su
                campo y el sistema las resta en su propia fila del libro. No las restes a mano.
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <label className={labelClass}>Fecha fiscal</label>
              <input
                type="date"
                value={fiscalDate}
                onChange={(e) => setFiscalDate(e.target.value)}
                className={inputClass}
              />
              <p className="text-[10px] font-bold text-slate-400 ml-1">
                Por defecto, el día comercial de Caracas. Si la dejás vacía, el backend
                imputa la fecha UTC de hoy.
              </p>
            </div>

            <div className="rounded-2xl border border-slate-100 bg-slate-50/60 p-4 space-y-4">
              <p className={labelClass}>Rango de facturas (Z físico)</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="flex flex-col gap-2">
                  <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
                    Cantidad <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={invoiceCount}
                    onChange={(e) => setInvoiceCount(e.target.value)}
                    placeholder="40"
                    className={inputClass}
                    required
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
                    Doc. desde <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={docFrom}
                    onChange={(e) => setDocFrom(e.target.value)}
                    placeholder="00000382"
                    className={inputClass}
                    required
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
                    Doc. hasta <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={docTo}
                    onChange={(e) => setDocTo(e.target.value)}
                    placeholder="00000421"
                    className={inputClass}
                    required
                  />
                </div>
              </div>
            </div>

            <div className="bg-slate-50 rounded-2xl p-3 text-xs font-mono border border-slate-100">
              <span className="text-slate-400">Farmacia:</span>{" "}
              <span className="font-bold text-slate-700">{pharmacyId || "—"}</span>
            </div>

            {formError && (
              <p className="text-sm font-bold text-red-600 bg-red-50 rounded-xl px-4 py-3">
                {formError}
              </p>
            )}

            <div className="flex flex-wrap gap-3 justify-end pt-1">
              <button
                type="button"
                onClick={onClose}
                className="px-6 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-sm transition-all"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all shadow-lg"
              >
                Registrar reporte Z
              </button>
            </div>
          </form>
        )}

        {step === "registering" && (
          <div className="p-10 flex flex-col items-center gap-4 text-center max-lg:p-6">
            <div className="animate-spin rounded-full h-10 w-10 border-4 border-slate-900 border-t-transparent" />
            <p className="text-sm font-bold text-slate-600">Registrando reporte Z en el libro de ventas...</p>
            <p className="text-[11px] font-bold text-slate-400 max-w-sm">
              {lastPrint
                ? `Con los datos de la última impresión: Z #${lastPrint.zNumber ?? "—"} · ${lastPrint.fiscalSerial ?? "—"}`
                : "Sin impresión previa en este navegador: el backend deriva el Nº Z y el serial de las facturas del día."}
            </p>
          </div>
        )}

        {step === "error" && (
          <div className="p-8 flex flex-col items-center gap-6 text-center max-lg:p-6">
            <div className="p-5 bg-red-50 rounded-full text-red-500">
              <HiOutlineXCircle size={48} />
            </div>
            <div>
              <p className="text-lg font-bold text-slate-800 mb-2">Error</p>
              <p className="text-sm text-slate-500 max-w-md">{errorMessage}</p>
            </div>
            {errorDetails && (
              <div className="w-full max-w-md bg-slate-50 rounded-2xl p-4 text-left border border-slate-200">
                <p className="text-xs font-black text-slate-500 uppercase tracking-wider mb-2">
                  Respuesta backend
                </p>
                <p className="text-xs font-mono font-bold text-red-600 break-all">{errorDetails}</p>
              </div>
            )}
            <div className="flex flex-wrap justify-center gap-3">
              <button
                type="button"
                onClick={() => void register()}
                className="px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all"
              >
                Reintentar
              </button>
              {mode === "register" && (
                <button
                  type="button"
                  onClick={() => setStep("form")}
                  className="px-6 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-sm transition-all"
                >
                  Registrar con datos del ticket
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="px-6 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-sm transition-all"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}

        {step === "result" && report && (
          <div className="p-6 space-y-5 max-lg:px-4">
            {sinLecturaMaquina && (
              <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
                <p className="text-xs font-black text-amber-700 uppercase tracking-wider">
                  El cierre quedó registrado sin la lectura de la máquina
                </p>
                <p className="text-sm font-bold text-amber-800 mt-1">
                  Se cargó el libro con los datos del sistema: no hay lectura del Z de la
                  máquina fiscal para comparar.
                </p>
                <p className="text-[11px] font-bold text-amber-700/80 mt-1">
                  Si el papel salió por la máquina fiscal, volvé a registrarlo desde la caja
                  que lo imprimió: la lectura se sube al imprimir.
                </p>
              </div>
            )}
            {report.libroEstado === "Pendiente" && (
              <div className="bg-red-50 border border-red-200 rounded-2xl p-4">
                <p className="text-xs font-black text-red-700 uppercase tracking-wider">
                  El cierre quedó registrado, pero su libro de ventas no
                </p>
                <p className="text-sm font-bold text-red-800 mt-1">
                  {cierre.imprime
                    ? `El papel ya salió: el reporte Z ${report.zNumber} está guardado y no se pierde. Lo que falta son las filas del libro de venta.`
                    : `No salió papel, pero el reporte Z ${report.zNumber} está guardado y no se pierde. Lo que falta son las filas del libro de venta.`}
                </p>
                <p className="text-[11px] font-bold text-red-700/80 mt-1">
                  {cierre.fuenteLibro === "maquina"
                    ? "Volvé a registrar este mismo cierre: el sistema rearma el libro que falta. Si sigue pendiente, avisale a la contadora antes de emitir el período."
                    : "Este cierre no tiene rango fiscal, así que el libro no se puede rearmar desde acá: avisale a la contadora antes de emitir el período."}
                </p>
              </div>
            )}
            {avisoMaquina && (
              <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
                <p className="text-xs font-black text-amber-700 uppercase tracking-wider">
                  Hay una diferencia entre las órdenes y la máquina fiscal
                </p>
                <p className="text-sm font-bold text-amber-800 mt-1">
                  {formatMoney(avisoMaquina.monto)}
                  {avisoMaquina.documentosMaquina != null &&
                  avisoMaquina.documentosSistema != null
                    ? ` · la máquina declara ${avisoMaquina.documentosMaquina} documentos y el sistema ${avisoMaquina.documentosSistema}`
                    : ""}
                </p>
                <p className="text-[11px] font-bold text-amber-700/80 mt-1">
                  El cierre queda registrado con los montos de la máquina. Revisalo con la
                  contadora antes de emitir el período.
                </p>
              </div>
            )}
            {!zSummary.ok && (
              <div className="bg-red-50 border border-red-100 rounded-2xl p-4">
                <p className="text-xs font-black text-red-600 uppercase tracking-wider">
                  Diferencia en el cuadre
                </p>
                <p className="text-sm font-bold text-red-700 mt-1">
                  Cobrado{" "}
                  {formatMoney(zSummary.payments.reduce((sum, p) => sum + p.amount, 0))} vs facturado{" "}
                  {formatMoney(zSummary.grossTotal)} · Diferencia {formatMoney(zSummary.salesDiff)}
                </p>
              </div>
            )}
            <div className="bg-emerald-50 border border-emerald-100 rounded-2xl p-4 text-center">
              <p className="text-sm font-black text-emerald-700">Reporte Z registrado</p>
              <p className="text-xs font-bold text-emerald-600/80 mt-1">
                Z #{report.zNumber} · {report.fiscalDate || "—"}
              </p>
            </div>

            <div className="bg-slate-50 rounded-2xl p-5 border border-slate-100">
              <div className="flex items-center gap-2 mb-3">
                <HiOutlineOfficeBuilding size={18} className="text-slate-500" />
                <h3 className="text-xs font-black text-slate-500 uppercase tracking-wider">
                  Datos fiscales
                </h3>
              </div>
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    Serial
                  </span>
                  <span className="font-bold text-slate-800">{report.fiscalSerial || "—"}</span>
                </div>
                <div>
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    ID
                  </span>
                  <span className="font-mono text-xs font-bold text-slate-700">
                    {report.id || "—"}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-4">
                <HiOutlineReceiptRefund size={18} className="text-slate-500" />
                <h3 className="text-xs font-black text-slate-500 uppercase tracking-wider">
                  Totales del día (backend)
                </h3>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-emerald-50 rounded-xl p-3">
                  <span className="text-[10px] font-bold text-emerald-600 uppercase tracking-wider block">
                    Ventas totales
                  </span>
                  <span className="text-base font-black text-emerald-700">
                    {formatMoney(totalDelDia.total)}
                  </span>
                  {/* La sub-línea dice cuánto del total se vendió sin comprobante fiscal.
                      Sólo se muestra si hay una parte fiscal: con el bloque fiscal en 0
                      (forma vieja de los modos sin máquina) el día entero es sin
                      comprobante y decir «incluye» se leería como si hubiera otra parte;
                      el monto ya es el total y la tarjeta de abajo lo detalla. */}
                  {totalDelDia.sinComprobante > 0 && totalDelDia.fiscal > 0 && (
                    <span className="text-[10px] font-bold text-emerald-600/70 block mt-1">
                      incluye {formatMoney(totalDelDia.sinComprobante)} sin comprobante fiscal
                    </span>
                  )}
                </div>
                <div className="bg-blue-50 rounded-xl p-3">
                  <span className="text-[10px] font-bold text-blue-600 uppercase tracking-wider block">
                    Base imponible
                  </span>
                  <span className="text-base font-black text-blue-700">
                    {formatMoney(report.libroVentas ? report.libroVentas.base : report.taxedSales)}
                  </span>
                  {/* En facturación simple el bloque fiscal del Z va en cero: las cifras
                      reales del día llegan del libro en `libroVentas`. */}
                  {report.libroVentas && (
                    <span className="text-[10px] font-bold text-blue-600/70 block mt-1">
                      IVA {formatMoney(report.libroVentas.iva)} · del libro de ventas
                    </span>
                  )}
                </div>
                <div className="bg-slate-50 rounded-xl p-3">
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block">
                    Exento
                  </span>
                  <span className="text-base font-black text-slate-700">
                    {formatMoney(report.libroVentas ? report.libroVentas.exento : report.exemptSales)}
                  </span>
                </div>
                <div className="bg-amber-50 rounded-xl p-3">
                  <span className="text-[10px] font-bold text-amber-600 uppercase tracking-wider block">
                    Contribuyentes
                  </span>
                  <span className="text-base font-black text-amber-700">
                    {report.taxpayers ?? "—"} / {report.nonTaxpayers ?? "—"}
                  </span>
                </div>
              </div>
            </div>

            {report.invoices && (
              <div className="rounded-2xl border border-slate-200 p-4 text-sm">
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-2">
                  Facturas
                </p>
                <p className="font-bold text-slate-800">
                  {report.invoices.count} docs · {report.invoices.docFrom} → {report.invoices.docTo}
                </p>
                {/* Las anuladas no salen en el papel: si el cierre las calla, el operador
                    lee un rango que no cuadra y no sabe por que (S8). */}
                {(report.invoices.anuladasCount ?? 0) > 0 && (
                  <p className="text-[11px] font-bold text-red-600 mt-1">
                    Anuladas: {report.invoices.anuladasCount}
                    {report.invoices.anuladasTotal != null
                      ? ` · ${formatMoney(report.invoices.anuladasTotal)}`
                      : ""}
                  </p>
                )}
              </div>
            )}

            {report.nonFiscalSales && report.nonFiscalSales.count > 0 && (
              <div className="rounded-2xl border border-slate-200 p-4 text-sm">
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-2">
                  Sin comprobante fiscal
                </p>
                <p className="font-bold text-slate-800">
                  {report.nonFiscalSales.count} docs
                  {report.nonFiscalSales.total != null
                    ? ` · ${formatMoney(report.nonFiscalSales.total)}`
                    : ""}
                </p>
                {(report.nonFiscalSales.anuladasCount ?? 0) > 0 && (
                  <p className="text-[11px] font-bold text-red-600 mt-1">
                    Anuladas: {report.nonFiscalSales.anuladasCount}
                    {report.nonFiscalSales.anuladasTotal != null
                      ? ` · ${formatMoney(report.nonFiscalSales.anuladasTotal)}`
                      : ""}
                  </p>
                )}
                <p className="text-[11px] font-bold text-slate-400 mt-1">
                  {report.nonFiscalSales.docFrom} → {report.nonFiscalSales.docTo}
                </p>
              </div>
            )}

            {(report.creditNotes || report.debitNotes) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                {report.creditNotes && (
                  <div className="rounded-2xl border border-slate-200 p-4">
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                      Notas de crédito
                    </p>
                    <p className="font-bold text-slate-800">
                      {report.creditNotes.count}
                      {report.creditNotes.total != null
                        ? ` · ${formatMoney(report.creditNotes.total)}`
                        : ""}
                    </p>
                  </div>
                )}
                {report.debitNotes && (
                  <div className="rounded-2xl border border-slate-200 p-4">
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                      Notas de débito
                    </p>
                    <p className="font-bold text-slate-800">
                      {report.debitNotes.count}
                      {report.debitNotes.total != null
                        ? ` · ${formatMoney(report.debitNotes.total)}`
                        : ""}
                    </p>
                  </div>
                )}
              </div>
            )}

            {report.taxWithholdingsCount != null && (
              <p className="text-xs font-bold text-slate-500">
                Retenciones IVA:{" "}
                <span className="text-slate-800">{report.taxWithholdingsCount}</span>
              </p>
            )}

            <p className="text-[11px] font-bold text-slate-400 text-center">
              {mode === "register"
                ? "No se imprimió nada en esta operación."
                : cierre.imprime
                  ? cierre.descripcion
                  : "No se imprimió nada: el libro se armó con los datos del sistema."}
            </p>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={onClose}
                className="px-8 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all shadow-lg"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
