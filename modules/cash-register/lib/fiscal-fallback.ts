// Fallback de impresion: cuando la facturacion digital falla (transporte,
// success=false, error o numeroControl ausente) se sintetizan los campos NO
// monetarios y se persiste por los endpoints existentes. Los montos NUNCA se
// tocan aqui: el total del documento sale de money.ts (fiscalItemsTotal/toBs2),
// igual que buildFiscalPayload, para no introducir una segunda matematica.

import { toBs2, fiscalItemsTotal, fiscalUnitPriceBs } from "./money.ts";

export const FALLBACK_NOTE_ERROR = "Facturacion digital fallida";

const FALLBACK_Z_STORAGE_KEY = "no-fiscal-z-reports";
const LAST_Z_PRINT_STORAGE_KEY = "last-z-print";

export interface FiscalFailure {
  success?: boolean | null;
  numeroControl?: string | null;
  error?: unknown;
}

// null/undefined = la llamada lanzo (error de transporte). Se trata como fallo.
export function isFiscalFailure(fac?: FiscalFailure | null): boolean {
  if (!fac) return true;
  if (fac.success === false) return true;
  if (fac.error) return true;
  if (fac.numeroControl == null) return true;
  return false;
}

/**
 * Rechazo FISCAL de verdad: `success: false` **con motivo**.
 *
 * No alcanza con `success === false` ni con `numeroControl == null`: la
 * respuesta normal de una venta es `facturacion: null` (la fila de `factura` la
 * escribe un `run_facturacion` desacoplado), y `cashier-accountant.service`
 * normaliza eso a `{success: false, error: null}`. Contar eso como rechazo
 * reportaba como fallida una venta que el backend **sí** registró: el operador
 * veía "la emisión fiscal no devolvió comprobante" con la orden ya insertada.
 */
export function facturacionRejected(
  fac?: { success?: boolean | null; error?: unknown } | null,
): boolean {
  if (!fac || fac.success !== false) return false;
  return typeof fac.error === "string" && fac.error.trim() !== "";
}

export function synthesizeFiscalNumber(prefix = "NF"): string {
  const n = Math.floor(Math.random() * 1e12)
    .toString()
    .padStart(12, "0");
  return `${prefix}${n}`;
}

export function synthesizeTrackingId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `nf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export interface FallbackInvoice {
  numeroControl: string;
  trackingid: string;
  serie: string;
  fecha: string;
  urlpdf: null;
  total: number;
}

// Mismos items que buildFiscalPayload (precio Bs = round2(usd * rate)) para que
// el total coincida con fiscalItemsTotal. no tocar montos.
export function buildFallbackInvoice(
  order: { medications: Array<{ quantity: number; price: number }>; rate?: number },
  now: Date = new Date(),
): FallbackInvoice {
  const rate = order.rate || 1;
  const items = (order.medications || []).map((m) => ({
    quantity: m.quantity,
    unit_price: fiscalUnitPriceBs(m.price, rate),
  }));
  return {
    numeroControl: synthesizeFiscalNumber(),
    trackingid: synthesizeTrackingId(),
    serie: "NF",
    fecha: now.toISOString(),
    urlpdf: null,
    total: fiscalItemsTotal(items),
  };
}

export function applyFallbackInvoiceToOrder<
  T extends { numeroControlInterno?: unknown; facturacion?: unknown },
>(order: T, invoice: FallbackInvoice): T {
  const existing = (order.facturacion ?? {}) as Record<string, unknown>;
  return {
    ...order,
    numeroControlInterno: invoice.numeroControl,
    facturacion: {
      ...existing,
      success: true,
      numeroControl: invoice.numeroControl,
      trackingid: invoice.trackingid,
      serie: invoice.serie,
      fecha: invoice.fecha,
      urlpdf: null,
      fallback: true,
    },
  } as T;
}

export interface FallbackZInvoiceLine {
  quantity?: number;
  unitPriceVes?: number;
  vatPercentage?: number;
  subtotalVes?: number;
}

export interface FallbackZInvoice {
  controlNumber?: string;
  totalVes?: number;
  lines?: FallbackZInvoiceLine[];
}

export interface FallbackZReport {
  z_number: number;
  fiscal_serial: string;
  fiscal_date: string;
  invoices: { count: number; doc_from: string; doc_to: string } | null;
  credit_notes: null;
  debit_notes: null;
  taxpayers: number;
  non_taxpayers: number;
  tax_withholdings_count: number;
  total_sales: number;
  /** Base imponible de lineas gravadas (sin IVA). */
  taxed_sales: number;
  /** IVA de las lineas gravadas. */
  iva_monto: number;
  exempt_sales: number;
  /** IGTF = total − (base + IVA + exento). */
  igtf_monto: number;
  fallback: true;
}

// Fecha fiscal = dia calendario de Caracas (UTC-4 fijo, sin DST desde 2016).
// No usar la zona del equipo: un cierre a las 21:44 local ya es el dia UTC
// siguiente y etiquetaria el Z un dia tarde (incidente DETODOFARMACY C.A).
export function caracasCalendarDate(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Caracas" });
}

export function buildFallbackZReport(input?: {
  sessionInvoices?: FallbackZInvoice[];
  pharmacyId?: string;
  now?: Date;
}): FallbackZReport {
  const now = input?.now ?? new Date();
  const invoices = input?.sessionInvoices ?? [];
  const fiscal_date = caracasCalendarDate(now);
  const z_number = Number(`${String(now.getHours()).padStart(2, "0")}${String(
    now.getMinutes(),
  ).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`);

  const first = invoices.find((i) => i.controlNumber);
  const last = [...invoices].reverse().find((i) => i.controlNumber);
  const total_sales = fiscalItemsTotal(
    invoices.map((i) => ({ quantity: 1, unit_price: toBs2(i.totalVes || 0) })),
  );

  // Base/IVA/exento reales por linea (si vienen); si no, todo gravado.
  let base = 0;
  let iva = 0;
  let exento = 0;
  for (const inv of invoices) {
    for (const l of inv.lines ?? []) {
      const sub = toBs2(l.subtotalVes ?? (Number(l.quantity) || 0) * (Number(l.unitPriceVes) || 0));
      const pct = Number(l.vatPercentage) || 0;
      if (pct > 0) {
        base += sub;
        iva += toBs2(sub * (pct / 100));
      } else {
        exento += sub;
      }
    }
  }
  base = toBs2(base);
  iva = toBs2(iva);
  exento = toBs2(exento);
  if (toBs2(base + iva + exento) === 0) {
    base = total_sales;
    iva = 0;
    exento = 0;
  }
  const igtf = Math.max(0, toBs2(total_sales - toBs2(base + iva + exento)));

  return {
    z_number,
    fiscal_serial: `${input?.pharmacyId || "NF"}-${fiscal_date}-${z_number}`,
    fiscal_date,
    invoices: invoices.length
      ? {
          count: invoices.length,
          doc_from: first?.controlNumber || "",
          doc_to: last?.controlNumber || "",
        }
      : null,
    credit_notes: null,
    debit_notes: null,
    taxpayers: invoices.length,
    non_taxpayers: 0,
    tax_withholdings_count: 0,
    total_sales,
    taxed_sales: base,
    iva_monto: iva,
    exempt_sales: exento,
    igtf_monto: igtf,
    fallback: true,
  };
}

export interface FallbackNote {
  numero_control: string;
  tracking_id: string;
  url_pdf: null;
  fecha: string;
  fiscal_success: false;
  fiscal_error: string;
}

export function buildFallbackNote(now: Date = new Date()): FallbackNote {
  return {
    numero_control: synthesizeFiscalNumber(),
    tracking_id: synthesizeTrackingId(),
    url_pdf: null,
    fecha: now.toISOString(),
    fiscal_success: false,
    fiscal_error: FALLBACK_NOTE_ERROR,
  };
}

export interface FallbackZMarker {
  pharmacyId: string;
  fiscalDate: string;
  zNumber: number;
}

function zMarkerKey(marker: FallbackZMarker): string {
  return `${marker.pharmacyId}|${marker.fiscalDate}|${marker.zNumber}`;
}

function readRegistry(
  storage?: Pick<Storage, "getItem" | "setItem">,
): string[] {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return [];
  try {
    const raw = s.getItem(FALLBACK_Z_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Registro local por navegador (limite conocido: no se comparte entre equipos).
export function recordFallbackZ(
  marker: FallbackZMarker,
  storage?: Pick<Storage, "getItem" | "setItem">,
): void {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return;
  const list = readRegistry(s);
  const key = zMarkerKey(marker);
  if (!list.includes(key)) {
    list.push(key);
    s.setItem(FALLBACK_Z_STORAGE_KEY, JSON.stringify(list));
  }
}

export function isFallbackZ(
  marker: FallbackZMarker,
  storage?: Pick<Storage, "getItem" | "setItem">,
): boolean {
  return readRegistry(storage).includes(zMarkerKey(marker));
}

/**
 * Identidad del ULTIMO Z impreso para una farmacia.
 *
 * Imprimir el Z y registrarlo en el libro de ventas son dos operaciones
 * separadas: la impresion guarda aca lo que devolvio la maquina fiscal (Nº Z y
 * serial) y el boton "Registrar en libro de ventas" la reusa para que el Z
 * registrado coincida con el ticket fisico. Si la maquina no devolvio nada, o
 * el papel salio por la POS80, los campos quedan en null y el backend deriva la
 * identidad desde las facturas del dia.
 */
export interface ZReportMaquinaCapturada {
  total: number;
  exento: number;
  base: number;
  iva: number;
  /** Última factura que declaró la máquina. El `desde` lo deriva el backend (R2). */
  doc_to?: string;
}

/**
 * Traduce el `ReportData` del servicio al bloque `maquina` del Z.
 *
 * `total` es la suma de los componentes que informó la máquina, no un total que
 * calcule el POS: si la trama no trae montos —firmware cuyo layout no está
 * documentado— devuelve `null` y el Z se guarda sin segunda lectura. Inventar ceros
 * haría aparecer una diferencia falsa contra el sistema.
 */
export function maquinaDesdeReporte(report: unknown): ZReportMaquinaCapturada | null {
  if (!report || typeof report !== "object") return null;
  const fila = report as Record<string, unknown>;
  const monto = (valor: unknown) =>
    typeof valor === "number" && Number.isFinite(valor) ? valor : 0;
  const dos = (valor: number) => Math.round(valor * 100) / 100;

  const exento = monto(fila.freeSalesTax);
  const base =
    monto(fila.generalRate1Sale) + monto(fila.reducedRate2Sale) + monto(fila.additionalRate3Sale);
  const iva =
    monto(fila.generalRate1Tax) + monto(fila.reducedRate2Tax) + monto(fila.additionalRate3Tax);
  const total = dos(exento) + dos(base) + dos(iva);
  // Sin un solo monto no hay nada que comparar: cero sería una lectura inventada.
  if (total === 0) return null;

  const ultima = fila.numberOfLastInvoice;
  const doc_to =
    typeof ultima === "number" && Number.isInteger(ultima) && ultima > 0
      ? String(ultima)
      : undefined;

  return {
    total: dos(total),
    exento: dos(exento),
    base: dos(base),
    iva: dos(iva),
    ...(doc_to ? { doc_to } : {}),
  };
}

export interface ZPrintedIdentity {
  pharmacyId: string;
  zNumber: number | null;
  fiscalSerial: string | null;
  /**
   * Lectura de la máquina capturada al imprimir. Viaja al backend cuando se
   * registra el Z, y es lo único que permite comparar máquina contra sistema.
   * Ausente en las identidades viejas: no se asume nada.
   */
  maquina?: ZReportMaquinaCapturada | null;
  /** Que dispositivo saco el papel: la maquina fiscal o la POS80. */
  via: "fiscal" | "pos80";
  /** ISO de cuando se imprimio (para mostrar/auditar el ultimo print). */
  printedAt: string;
}

function readLastPrints(
  storage?: Pick<Storage, "getItem" | "setItem">,
): ZPrintedIdentity[] {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return [];
  try {
    const raw = s.getItem(LAST_Z_PRINT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is ZPrintedIdentity =>
        !!entry && typeof entry === "object" && typeof entry.pharmacyId === "string",
    );
  } catch {
    return [];
  }
}

// Mismo limite conocido que el registro "no fiscal": una entrada por farmacia
// en el localStorage de ESTE navegador, asi que un Z impreso en otra caja no
// aparece aca.
export function recordLastZPrint(
  identity: ZPrintedIdentity,
  storage?: Pick<Storage, "getItem" | "setItem">,
): void {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return;
  const list = readLastPrints(s).filter(
    (entry) => entry.pharmacyId !== identity.pharmacyId,
  );
  list.push(identity);
  s.setItem(LAST_Z_PRINT_STORAGE_KEY, JSON.stringify(list));
}

export function readLastZPrint(
  pharmacyId: string,
  storage?: Pick<Storage, "getItem" | "setItem">,
): ZPrintedIdentity | null {
  if (!pharmacyId) return null;
  return readLastPrints(storage).find((entry) => entry.pharmacyId === pharmacyId) ?? null;
}

const BOOK_REGISTRATION_STORAGE_KEY = "book-registration";

/**
 * Ultima vez que ESTE navegador cargo el libro de ventas de una farmacia.
 *
 * Existe por un falso positivo real: cargar el libro crea la fila del Z del dia
 * en el backend (sin imprimir nada), y el aviso de "ya se emitio un Z hoy"
 * leia esa fila como si el papel ya hubiera salido. Con este registro la
 * verificacion puede distinguir "el dia ya esta en el libro" de "el Z ya se
 * imprimio en esta caja". Mismo limite conocido que el resto de los registros
 * locales: vive en el navegador de esta terminal, no se comparte entre equipos.
 */
export interface BookRegistration {
  pharmacyId: string;
  /** Fecha fiscal (calendario Caracas) del libro que se cargo. */
  fiscalDate: string;
  zNumber: number | null;
  /** ISO de cuando se cargo. */
  registeredAt: string;
}

function readBookRegistrations(
  storage?: Pick<Storage, "getItem" | "setItem">,
): BookRegistration[] {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return [];
  try {
    const raw = s.getItem(BOOK_REGISTRATION_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is BookRegistration =>
        !!entry &&
        typeof entry === "object" &&
        typeof entry.pharmacyId === "string" &&
        typeof entry.fiscalDate === "string",
    );
  } catch {
    return [];
  }
}

/** Guarda la carga del libro: una entrada por farmacia, gana la ultima. */
export function recordBookRegistration(
  entry: BookRegistration,
  storage?: Pick<Storage, "getItem" | "setItem">,
): void {
  const s =
    storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!s) return;
  const list = readBookRegistrations(s).filter(
    (item) => item.pharmacyId !== entry.pharmacyId,
  );
  list.push(entry);
  // La carga del libro YA quedo hecha en el backend: un almacenamiento lleno o
  // bloqueado no puede tumbar el registro que el operador acaba de completar.
  try {
    s.setItem(BOOK_REGISTRATION_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Sin marca local el aviso del dia vuelve a ser el conservador; nada mas.
  }
}

export function readBookRegistration(
  pharmacyId: string,
  storage?: Pick<Storage, "getItem" | "setItem">,
): BookRegistration | null {
  if (!pharmacyId) return null;
  return (
    readBookRegistrations(storage).find((entry) => entry.pharmacyId === pharmacyId) ?? null
  );
}
