// Decisiones PURAS de la emision de notas de credito desde el dialogo de facturas.
//
// Regla central: la UI NUNCA reporta exito ni imprime si la persistencia fallo.
// El comprobante impreso de una nota de credito queda reservado al caso en
// que la NC ya se guardo (y el stock ya se devolvio) pero fallo la impresora
// fiscal; ahi solo se ofrece impresion bajo demanda, con un click explicito.
//
// Sin React, sin DOM y sin red: testeable con `node --test`.

export type NotaCreditoStep =
  | "success"
  | "stored-not-printed"
  | "emitted-not-persisted"
  | "error";

export interface NotaCreditoOutcomeInput {
  /**
   * true SOLO cuando el backend confirma que la NC quedo persistida (y el stock
   * se devolvio). Cualquier otro valor (`false`, `undefined`, no booleano) se
   * lee como "no confirmado" y NUNCA se reporta como exito.
   */
  persisted?: boolean;
  /** Motivo/error de persistencia cuando `persisted` no es true. */
  persistError?: unknown;
  /** true cuando la impresion fiscal termino bien. Se ignora si no persistio. */
  printed?: boolean;
  /** Error de la impresora fiscal cuando `persisted` es true y `printed` false. */
  printError?: unknown;
  /**
   * true cuando el comprobante fiscal YA fue emitido aunque la persistencia
   * falle (camino digital/TFHKA). Cambia el mensaje: existe documento fiscal,
   * no se debe reintentar la emision, y el stock no quedo guardado.
   */
  fiscallyEmitted?: boolean;
}

/**
 * Cuerpo (ya desenvuelto) del 200 del camino digital/TFHKA.
 * `persisted` ausente o no booleano se normaliza a `false`: desconocido NO es
 * exito confirmado. `persist_error` (snake_case) se expone como `persistError`.
 */
export interface NotaCreditoPersistOutcome {
  persisted: boolean;
  persistError: string | null;
}

export interface NotaCreditoDecision {
  step: NotaCreditoStep;
  /** Mensaje principal para el operador. */
  message: string;
  /** Motivo tecnico corto para soporte; undefined cuando no hay. */
  reason?: string;
  /** La decision NUNCA imprime por si sola. */
  shouldPrint: boolean;
  /** La UI debe ofrecer impresion por la POS80 bajo demanda (click explicito). */
  canPrintOnDemand: boolean;
}

export const NOTA_CREDITO_ERROR_PREFIX = "No se pudo emitir la nota de crédito";
export const NOTA_CREDITO_GENERIC_ERROR =
  "No se pudo emitir la nota de crédito. No se guardó ni se imprimió nada; verifique la conexión e intente nuevamente.";
export const NOTA_CREDITO_SUCCESS = "Nota de crédito emitida correctamente";
export const NOTA_CREDITO_STORED_NOT_PRINTED =
  "La nota de crédito se guardó y el stock fue devuelto, pero no se pudo imprimir en la impresora fiscal. Puede imprimir el comprobante por la POS80 cuando lo necesite.";
export const NOTA_CREDITO_EMITTED_NOT_PERSISTED =
  "La nota de crédito ya fue emitida ante la autoridad fiscal, pero no se guardó en el sistema y el stock no fue devuelto. No vuelva a emitir la nota para no duplicar el documento fiscal.";

/** Mensaje honesto para "fiscal emitida pero NO persistida", con el motivo del backend. */
export function buildEmittedNotPersistedMessage(reason?: string | null): string {
  return reason
    ? `${NOTA_CREDITO_EMITTED_NOT_PERSISTED} Motivo informado: ${reason}`
    : NOTA_CREDITO_EMITTED_NOT_PERSISTED;
}

/**
 * Normaliza el cuerpo de la respuesta TFHKA. Solo `persisted === true` confirma
 * la persistencia; un valor ausente o no booleano se lee como desconocido y cae
 * a `false` para que la UI nunca lo presente como exito confirmado.
 */
export function normalizeNotaCreditoPersistOutcome(
  raw: unknown,
): NotaCreditoPersistOutcome {
  if (raw == null || typeof raw !== "object") {
    return { persisted: false, persistError: null };
  }
  const body = raw as Record<string, unknown>;
  const rawError = body.persist_error ?? body.persistError;
  return {
    persisted: body.persisted === true,
    persistError:
      typeof rawError === "string" && rawError.trim() ? rawError.trim() : null,
  };
}

// El backend Rust puede responder el motivo en `message`, `error` o `detail`
// (es la convencion que ya usan los servicios del repo), envuelto o no en
// `response.data` / `data.data`, y a veces como string `Internal("...")`.
const MESSAGE_KEYS = ["message", "error", "detail", "details", "reason", "msg"] as const;
const NESTED_ERROR_KEYS = ["data", "response", "resp", "nota", "body"] as const;
const MAX_REASON_LENGTH = 240;

// Mensajes genericos de Axios/transporte que NO son un motivo del backend y no
// deben mostrarse como causa: si aparecen, se usa el texto honesto de respaldo.
const IGNORED_TRANSPORT_REASONS = [
  /^network error$/i,
  /^request failed with status code \d+$/i,
  /^timeout of \d+\s*ms exceeded$/i,
  /^request aborted$/i,
];

function readable(text: string): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > MAX_REASON_LENGTH
    ? `${collapsed.slice(0, MAX_REASON_LENGTH - 3).trimEnd()}...`
    : collapsed;
}

/** El backend Rust a veces serializa `AppError` como `Internal("...")`. */
function unwrapBackendError(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^[A-Za-z]+\(["']([\s\S]*)["']\)$/);
  return match ? match[1] : trimmed;
}

function pickMessage(value: unknown, depth = 0): string | null {
  if (value == null) return null;
  if (typeof value === "string") return readable(unwrapBackendError(value));
  if (typeof value !== "object") return null;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = pickMessage(item, depth);
      if (found) return found;
    }
    return null;
  }

  const obj = value as Record<string, unknown>;
  // Primero la respuesta HTTP anidada (Axios: `response.data.message`), para no
  // quedarnos con el generico "Request failed with status code 400".
  if (depth < 3) {
    for (const key of NESTED_ERROR_KEYS) {
      const found = pickMessage(obj[key], depth + 1);
      if (found) return found;
    }
  }
  for (const key of MESSAGE_KEYS) {
    const found = pickMessage(obj[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Extrae el motivo del backend de un error desconocido (Axios, Error, objeto o
 * string) como UNA sola linea legible. Devuelve null cuando no hay motivo usable.
 */
export function extractNotaCreditoReason(error: unknown): string | null {
  const reason = pickMessage(error);
  if (!reason) return null;
  return IGNORED_TRANSPORT_REASONS.some((rx) => rx.test(reason)) ? null : reason;
}

/**
 * Normaliza un error desconocido a un mensaje corto y accionable en espanol.
 * Nunca inventa exito ni imprime; si no hay motivo del backend usa un texto
 * honesto que aclara que no se guardo nada.
 */
export function normalizeNotaCreditoError(
  error: unknown,
  fallback: string = NOTA_CREDITO_GENERIC_ERROR,
): string {
  const reason = extractNotaCreditoReason(error);
  return reason ? `${NOTA_CREDITO_ERROR_PREFIX}: ${reason}` : fallback;
}

/**
 * Decide el proximo paso de la UI a partir de persistir y de imprimir.
 * Sesgo de seguridad: si no persistio, no hay exito y no se imprime.
 */
export function decideNotaCreditoOutcome(
  input: NotaCreditoOutcomeInput,
): NotaCreditoDecision {
  if (input.persisted !== true) {
    const reason = extractNotaCreditoReason(input.persistError);
    if (input.fiscallyEmitted) {
      // El documento fiscal ya existe: no se puede reportar exito ni imprimir, y
      // el operador no debe reintentar la emision (duplicaria el comprobante).
      return {
        step: "emitted-not-persisted",
        message: buildEmittedNotPersistedMessage(reason),
        reason: reason ?? undefined,
        shouldPrint: false,
        canPrintOnDemand: false,
      };
    }
    return {
      step: "error",
      message: normalizeNotaCreditoError(input.persistError),
      reason: reason ?? undefined,
      shouldPrint: false,
      canPrintOnDemand: false,
    };
  }

  if (!input.printed) {
    const reason = extractNotaCreditoReason(input.printError);
    return {
      step: "stored-not-printed",
      message: NOTA_CREDITO_STORED_NOT_PRINTED,
      reason: reason ?? undefined,
      shouldPrint: false,
      canPrintOnDemand: true,
    };
  }

  return {
    step: "success",
    message: NOTA_CREDITO_SUCCESS,
    shouldPrint: false,
    canPrintOnDemand: false,
  };
}

// ---------------------------------------------------------------------------
// Seleccion PARCIAL de lineas a acreditar.
//
// El backend ya acepta `detalles` parciales (valida 0 < cantidad <= cantidad
// facturada contra el detalle persistido). Este bloque concentra TODA la
// aritmetica de la seleccion para que el dialogo quede como un renderer delgado
// y para que el total del movimiento NUNCA se calcule sobre la factura completa.
// Sigue siendo puro: sin React, sin DOM, sin red.
// ---------------------------------------------------------------------------

/** Campos del detalle de factura que necesita la seleccion. */
export interface NotaCreditoDetalleSource {
  id: string;
  producto_id?: string | null;
  descripcion: string;
  cantidad: number;
  precio_unitario_ves: number;
  iva_porcentaje: number;
}

/** Estado editable de UNA linea del dialogo. */
export interface NotaCreditoLineSelection {
  detalleFacturaId: string;
  productoId: string;
  descripcion: string;
  /** Cantidad facturada en la factura original: tope maximo acreditable. */
  cantidadFacturada: number;
  precioUnitarioVes: number;
  ivaPorcentaje: number;
  /** true cuando la linea se incluye en la nota de credito. */
  seleccionada: boolean;
  /** Cantidad a acreditar tal como la escribio el operador (string crudo). */
  cantidad: string;
}

/** Entrada de `detalles` del payload local (misma forma que espera el backend). */
export interface NotaCreditoDetallePayload {
  detalle_factura_id: string;
  descripcion: string;
  cantidad: number;
  precio_unitario_ves: number;
  iva_porcentaje: number;
}

/** Resultado de la seleccion: total a acreditar + detalles a enviar. */
export interface NotaCreditoSelectionTotals {
  /** Total (base + IVA) de las lineas seleccionadas y validas, a 2 decimales. */
  totalVes: number;
  /** Cuantas lineas estan tildadas (aunque tengan una cantidad invalida). */
  seleccionadas: number;
  /** Cuantas lineas tiene la factura. */
  totalLineas: number;
  /** Solo las lineas seleccionadas y validas, con la cantidad elegida. */
  detalles: NotaCreditoDetallePayload[];
}

export const NOTA_CREDITO_SIN_SELECCION =
  "Seleccioná al menos un ítem para acreditar.";

// Espeja toBs2 de modules/cash-register/lib/money.ts. Se reimplementa aqui a
// proposito para que este modulo siga siendo puro y sin dependencias, y pueda
// correr directo con `node --experimental-strip-types`.
function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Parsea la cantidad cruda del input. Devuelve null cuando no es un numero
 * usable, de modo que la validacion pueda distinguir "no numerico" de
 * "cero/negativo" (que si se parsea pero se rechaza con otro motivo).
 */
function parseCantidad(raw: string): number | null {
  const normalized = String(raw ?? "")
    .trim()
    .replace(",", ".");
  if (!/^[-+]?\d+(\.\d+)?$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

/**
 * Construye el estado inicial: TODAS las lineas seleccionadas con su cantidad
 * facturada completa, para que el caso habitual (devolucion total) siga siendo
 * un solo click.
 */
export function buildNotaCreditoLineSelection(
  detalles: readonly NotaCreditoDetalleSource[] | null | undefined,
): NotaCreditoLineSelection[] {
  if (!Array.isArray(detalles)) return [];
  return detalles.map((d) => ({
    detalleFacturaId: String(d.id ?? ""),
    productoId: String(d.producto_id ?? ""),
    descripcion: String(d.descripcion ?? ""),
    cantidadFacturada: Number(d.cantidad ?? 0),
    precioUnitarioVes: Number(d.precio_unitario_ves ?? 0),
    ivaPorcentaje: Number(d.iva_porcentaje ?? 0),
    seleccionada: true,
    cantidad: String(d.cantidad ?? 0),
  }));
}

/**
 * Valida UNA linea seleccionada. Devuelve el motivo en espanol, o null si esta
 * bien (o si la linea no esta seleccionada: una linea no usada no se valida).
 */
export function validateNotaCreditoLine(
  linea: NotaCreditoLineSelection,
): string | null {
  if (!linea.seleccionada) return null;
  const nombre = linea.descripcion || "Ítem sin descripción";
  const cantidad = parseCantidad(linea.cantidad);
  if (cantidad === null) {
    return `La cantidad de "${nombre}" no es un número válido.`;
  }
  if (cantidad <= 0) {
    return `La cantidad de "${nombre}" debe ser mayor a cero.`;
  }
  if (cantidad > linea.cantidadFacturada) {
    return `La cantidad de "${nombre}" no puede superar lo facturado (${linea.cantidadFacturada}).`;
  }
  return null;
}

/**
 * Devuelve TODOS los problemas de la seleccion, en espanol. Lista vacia = se
 * puede emitir. Nunca devuelve null: el dialogo muestra los motivos junto al
 * boton en vez de deshabilitarlo en silencio.
 */
export function validateNotaCreditoLineSelection(
  lineas: readonly NotaCreditoLineSelection[],
): string[] {
  const seleccionadas = lineas.filter((l) => l.seleccionada);
  if (seleccionadas.length === 0) return [NOTA_CREDITO_SIN_SELECCION];
  return lineas
    .map((l) => validateNotaCreditoLine(l))
    .filter((motivo): motivo is string => motivo !== null);
}

/** Total (base + IVA) de una linea para la cantidad elegida, a 2 decimales. */
export function computeNotaCreditoLineTotal(
  linea: NotaCreditoLineSelection,
): number {
  if (!linea.seleccionada) return 0;
  const cantidad = parseCantidad(linea.cantidad);
  if (cantidad === null || cantidad <= 0 || cantidad > linea.cantidadFacturada) {
    return 0;
  }
  const base = cantidad * linea.precioUnitarioVes;
  return round2(base * (1 + (linea.ivaPorcentaje || 0) / 100));
}

/**
 * Calcula el total a acreditar y el payload `detalles` usando SOLO las lineas
 * seleccionadas y validas. Cada linea se redondea a 2 decimales y luego se
 * redondea el acumulado; jamas se usa la factura completa.
 */
export function computeNotaCreditoSelectionTotals(
  lineas: readonly NotaCreditoLineSelection[],
): NotaCreditoSelectionTotals {
  const seleccionadas = lineas.filter((l) => l.seleccionada);
  const detalles: NotaCreditoDetallePayload[] = [];
  let total = 0;

  for (const linea of seleccionadas) {
    const motivo = validateNotaCreditoLine(linea);
    if (motivo) continue;
    const cantidad = parseCantidad(linea.cantidad) as number;
    total += computeNotaCreditoLineTotal(linea);
    detalles.push({
      detalle_factura_id: linea.detalleFacturaId,
      descripcion: linea.descripcion,
      cantidad,
      precio_unitario_ves: linea.precioUnitarioVes,
      iva_porcentaje: linea.ivaPorcentaje,
    });
  }

  return {
    totalVes: round2(total),
    seleccionadas: seleccionadas.length,
    totalLineas: lineas.length,
    detalles,
  };
}

// ---------------------------------------------------------------------------
// Metodo de pago de la nota de credito.
//
// Regla: la nota de credito devuelve el dinero POR DONDE ENTRO. Hereda el
// metodo de la venta que acredita; nunca arranca en "Efectivo" porque eso le
// resta al cajon de efectivo un monto que ese cajon nunca recibio y el arqueo
// no puede cuadrar (caso real: FarmaDeTodos Vista Mar, 29-11-2026).
//
// Sigue siendo puro: sin React, sin DOM, sin red.
// ---------------------------------------------------------------------------

/** Metodos que el sistema guarda en `transaccion.metodo_pago` y ofrece el dialogo. */
export const NOTA_CREDITO_METODOS = [
  "Efectivo",
  "TarjetaDebito",
  "TarjetaCredito",
  "Transferencia",
  "Cheque",
  "PagoMovil",
  "Biopago",
  // Modelos de venta que el backend tambien persiste, en mayusculas con guion
  // bajo. Si faltan aca, la NC los guarda como Efectivo: el mismo bug, otro metodo.
  "DivisaElectronica",
  "Cashea",
  "Credito",
  "SaldoFavor",
] as const;

/**
 * Default SOLO para facturas viejas sin transacciones usables: es el valor
 * historico del dialogo y no se puede deducir otro desde los datos.
 */
export const NOTA_CREDITO_METODO_FALLBACK = "Efectivo";

/** Campos de un pago de la factura que necesita la herencia del metodo. */
export interface NotaCreditoPagoSource {
  metodo_pago?: unknown;
  metodoPago?: unknown;
  monto_ves?: number | string | null;
  monto_original?: number | string | null;
  /** El camino de caja entrega los montos en camelCase. */
  montoVes?: number | string | null;
  montoOriginal?: number | string | null;
  /** Moneda del pago y tasa: sin esto un monto en divisa se compara como Bs. */
  moneda?: string | null;
  tasa_cambio?: number | string | null;
  tasaCambio?: number | string | null;
}

/** Categoria de pago que acepta la impresora/servicio fiscal. */
export type FiscalUnitMethod =
  | "cash"
  | "card"
  | "credit_card"
  | "transfer"
  | "mobile_payment"
  | "other";

/**
 * Lee el metodo de un pago. La API lo entrega como string, pero la fila cruda de
 * SurrealDB es un enum de una sola clave (`{ TarjetaDebito: {} }`): las dos
 * formas se leen, y cualquier otra cosa se descarta en vez de inventar un metodo.
 */
function readMetodoPago(value: unknown): string | null {
  if (typeof value === "string") {
    const texto = value.trim();
    return texto || null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const clave = Object.keys(value as Record<string, unknown>)[0];
    return typeof clave === "string" && clave.trim() ? clave.trim() : null;
  }
  return null;
}

/**
 * Normaliza un metodo escrito de cualquier forma al nombre canonico, o null si
 * no es uno de los metodos conocidos. Desconocido NO es Efectivo: es null, para
 * que el llamador decida el default en vez de atribuirle el dinero al cajon.
 */
function canonicalMetodo(metodo: string | null): string | null {
  if (!metodo) return null;
  const clave = metodo.toLowerCase().replace(/[\s_-]/g, "");
  for (const conocido of NOTA_CREDITO_METODOS) {
    if (conocido.toLowerCase() === clave) return conocido;
  }
  return null;
}

/**
 * Valor del pago en bolivares. `monto_ves` ya viene en Bs; un `monto_original` en
 * divisa se lleva a Bs con su tasa. Comparar el numero crudo de un pago en USD
 * contra uno en Bs elige el canal equivocado en facturas mixtas.
 */
function montoEnBs(pago: NotaCreditoPagoSource): number {
  const enBs = pago?.monto_ves ?? pago?.montoVes;
  if (enBs != null) return Number(enBs) || 0;

  const original = Number(pago?.monto_original ?? pago?.montoOriginal ?? 0) || 0;
  const moneda = String(pago?.moneda ?? "").trim().toUpperCase();
  const tasa = Number(pago?.tasa_cambio ?? pago?.tasaCambio ?? 0) || 0;
  return moneda === "USD" && tasa > 0 ? original * tasa : original;
}

/**
 * Metodo con el que se debe registrar la nota de credito: el de la venta que se
 * acredita. Los pagos partidos del mismo canal se suman y gana el de mayor valor
 * en Bs.
 *
 * Devuelve `null` cuando la factura TIENE pagos pero ninguno es un metodo
 * conocido: ahi no se sabe por donde entro el dinero y suponer "Efectivo" le
 * resta al cajon un monto que nunca recibio. El default solo aplica a facturas
 * viejas sin transacciones, donde no hay nada que deducir.
 */
export function resolveNotaCreditoPaymentMethod(
  transacciones?: readonly NotaCreditoPagoSource[] | null,
  fallback: string = NOTA_CREDITO_METODO_FALLBACK,
): string | null {
  if (!Array.isArray(transacciones) || transacciones.length === 0) return fallback;

  const totales = new Map<string, number>();
  for (const pago of transacciones) {
    const metodo = canonicalMetodo(readMetodoPago(pago?.metodo_pago ?? pago?.metodoPago));
    if (!metodo) continue;
    totales.set(metodo, (totales.get(metodo) ?? 0) + montoEnBs(pago));
  }
  if (totales.size === 0) return null;

  let mejor: string | null = null;
  let mejorMonto = Number.NEGATIVE_INFINITY;
  for (const [metodo, monto] of totales) {
    if (monto > mejorMonto) {
      mejorMonto = monto;
      mejor = metodo;
    }
  }
  return mejor;
}

/**
 * Traduce el metodo heredado a la categoria que entiende la maquina fiscal. Sin
 * coincidencia devuelve `other`: el comprobante fiscal nunca debe declarar
 * "efectivo" un pago que se hizo por otro canal.
 *
 * Acepta tambien el enum crudo de SurrealDB (`{ PagoMovil: {} }`): el llamador le
 * pasa `transaccion.metodo_pago` sin normalizar y tirar aca un TypeError aborta
 * la emision fiscal.
 */
export function mapMetodoPagoToFiscalUnit(metodo?: unknown): FiscalUnitMethod {
  switch (canonicalMetodo(readMetodoPago(metodo))) {
    case "Efectivo":
      return "cash";
    case "TarjetaDebito":
      return "card";
    case "TarjetaCredito":
      return "credit_card";
    case "Transferencia":
      return "transfer";
    case "PagoMovil":
      return "mobile_payment";
    default:
      return "other";
  }
}

// ---------------------------------------------------------------------------
// Opciones del selector de metodo de pago.
//
// Se derivan de NOTA_CREDITO_METODOS a proposito: cuando el resolver aprende un
// metodo nuevo y la lista del <select> se escribe a mano, el campo queda en
// blanco y el operador termina eligiendo cualquier cosa visible, que es como
// vuelve el descuadre del cajon. Una sola fuente, sin desincronizacion posible.
// ---------------------------------------------------------------------------

/** Nombre que ve el operador para cada metodo canonico. */
export const NOTA_CREDITO_METODO_LABELS: Record<string, string> = {
  Efectivo: "Efectivo",
  TarjetaDebito: "Tarjeta Débito",
  TarjetaCredito: "Tarjeta Crédito",
  PagoMovil: "Pago Móvil",
  Transferencia: "Transferencia",
  Cheque: "Cheque",
  Biopago: "Biopago",
  DivisaElectronica: "Divisa Electrónica",
  Cashea: "Cashea",
  Credito: "Crédito de comercio",
  SaldoFavor: "Saldo a favor",
};

export interface NotaCreditoPaymentOption {
  value: string;
  label: string;
}

/**
 * Opciones del selector, en el orden de NOTA_CREDITO_METODOS. Un metodo sin
 * etiqueta cae a su propio identificador en vez de desaparecer del selector.
 */
export function notaCreditoPaymentOptions(): NotaCreditoPaymentOption[] {
  return NOTA_CREDITO_METODOS.map((metodo) => ({
    value: metodo,
    label: NOTA_CREDITO_METODO_LABELS[metodo] ?? metodo,
  }));
}

// ---------------------------------------------------------------------------
// Canal distinto al de la venta.
//
// Devolver por un canal que la venta no uso deja al cajon de ese canal pagando
// plata que nunca recibio: el arqueo no puede cuadrar. Se permite (a veces el
// cliente necesita el efectivo), pero el operador tiene que saberlo y
// confirmarlo, y el cierre lo marca.
// ---------------------------------------------------------------------------

/** Canales con los que se cobro la venta. Vacio = no hay dato (factura vieja). */
export function notaCreditoSaleChannels(
  transacciones?: readonly NotaCreditoPagoSource[] | null,
): string[] {
  if (!Array.isArray(transacciones)) return [];
  const canales = new Set<string>();
  for (const pago of transacciones) {
    const metodo = canonicalMetodo(readMetodoPago(pago?.metodo_pago ?? pago?.metodoPago));
    if (metodo) canales.add(metodo);
  }
  return [...canales];
}

/**
 * true cuando el metodo elegido no es ninguno de los que la venta uso. Sin pagos
 * conocidos no se puede juzgar: no se avisa de algo que no se sabe.
 */
export function isNotaCreditoChannelMismatch(
  metodo: string | null | undefined,
  transacciones?: readonly NotaCreditoPagoSource[] | null,
): boolean {
  const canales = notaCreditoSaleChannels(transacciones);
  if (canales.length === 0) return false;
  const elegido = canonicalMetodo(readMetodoPago(metodo));
  if (!elegido) return false;
  return !canales.includes(elegido);
}

/** Etiqueta legible de un canal, para los textos al operador. */
function etiquetaCanal(metodo: string): string {
  return NOTA_CREDITO_METODO_LABELS[metodo] ?? metodo;
}

/**
 * Aviso para el operador: en que canal se cobro, por cual esta devolviendo y que
 * le va a pasar al cajon. Es texto para mostrar, no una decision.
 */
export function describeNotaCreditoChannelMismatch(
  metodo: string,
  canales: readonly string[],
): string {
  const cobrado = canales.map(etiquetaCanal).join(", ");
  const devuelto = etiquetaCanal(metodo);
  return `Esta venta se cobró con ${cobrado} y estás devolviendo por ${devuelto}. La caja de ${devuelto} va a tener que entregar dinero que no recibió en este turno, así que su arqueo no va a cuadrar. Si el cliente necesita el dinero por un medio distinto al de la venta, esto no es una nota de crédito: es una salida de caja.`;
}
