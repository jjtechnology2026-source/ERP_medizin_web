// Limite de descuento permitido sin internet (caso D3 de
// `odd/tasks/pos-offline-desktop.md` y S18).
//
// El POS puede vender con descuentos de catalogo sin red, pero un descuento
// grande es una accion sensible: sin internet no hay forma de consultar la
// politica de la farmacia, asi que se aplica un tope local y, por encima de el,
// la venta exige el PIN propio del agente verificado contra el verificador
// cacheado en la terminal (`requireOfflinePin`, nunca un booleano).
//
// EL LIMITE VIVE ACA Y SOLO ACA: es un porcentaje sobre el subtotal sin descuento
// de la orden. Ajustarlo es cambiar esta constante; no hay otra copia de la regla
// en el POS ni en la UI.
//
// Modulo PURO: recibe las lineas del carrito y devuelve el veredicto. No toca la
// base ni la red, asi la regla que protege la caja se prueba sin navegador.

/**
 * Porcentaje maximo de descuento permitido sin el PIN del agente, calculado
 * sobre el subtotal SIN descuento de la orden (0 a 100).
 *
 * 10 % por defecto: cubre descuentos de catalogo habituales y deja cualquier
 * descuento mayor detras del PIN del agente.
 */
export const DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT = 10;

/** Codigo recursable del rechazo por descuento sobre el limite. */
export const DISCOUNT_LIMIT_EXCEEDED_CODE = "DISCOUNT_LIMIT_EXCEEDED";

export interface DiscountLineInput {
  /** Precio unitario final (con descuento ya aplicado), en unidades mayores. */
  price: number;
  quantity: number;
  /** Descuento porcentual del catalogo aplicado a esa linea (0 a 100). */
  discount?: number | null;
}

export interface DiscountAssessment {
  /** Subtotal final de la orden (suma de `price * quantity`). */
  subtotal: number;
  /** Subtotal sin descuento: `price * quantity / (1 - discount / 100)`. */
  undiscountedSubtotal: number;
  /** Monto descontado en unidades mayores. */
  discountAmount: number;
  /** Porcentaje de descuento sobre el subtotal sin descuento. */
  discountPercent: number;
  /** Limite aplicado, en porcentaje. */
  limitPercent: number;
  /** `true` si el descuento supera el limite y exige el PIN del agente. */
  exceeded: boolean;
}

const EPSILON = 1e-9;

/**
 * Calcula el descuento efectivo de la orden y si supera el limite offline.
 *
 * El porcentaje es `descuento / subtotal sin descuento`, no el promedio simple de
 * los porcentajes de cada linea: dos lineas con descuentos distintos pesan lo que
 * pesan en la plata.
 */
export function assessOrderDiscount(
  lines: readonly DiscountLineInput[],
  options: { limitPercent?: number } = {},
): DiscountAssessment {
  const limitPercent = normalizarLimite(options.limitPercent);

  let subtotal = 0;
  let undiscountedSubtotal = 0;
  let cienPorCiento = false;

  for (const line of lines ?? []) {
    const price = numeroFinito(line?.price) ?? 0;
    const quantity = numeroFinito(line?.quantity) ?? 0;
    const final = Math.max(0, price) * Math.max(0, quantity);
    const rawDiscount = numeroFinito(line?.discount) ?? 0;
    const discount = rawDiscount > 0 ? rawDiscount : 0;

    subtotal += final;

    if (discount <= 0) {
      undiscountedSubtotal += final;
      continue;
    }

    if (discount >= 100) {
      // Un 100 % de descuento no tiene precio de lista finito: siempre excede.
      cienPorCiento = true;
      continue;
    }

    undiscountedSubtotal += final / (1 - discount / 100);
  }

  const discountAmount = Math.max(0, undiscountedSubtotal - subtotal);
  const discountPercent =
    undiscountedSubtotal > 0 ? (discountAmount / undiscountedSubtotal) * 100 : 0;
  const exceeded = cienPorCiento || discountPercent > limitPercent + EPSILON;

  return {
    subtotal,
    undiscountedSubtotal,
    discountAmount,
    discountPercent: cienPorCiento ? 100 : discountPercent,
    limitPercent,
    exceeded,
  };
}

/** Mensaje explicito del rechazo: cuanto se pidio, cual es el limite y que falta. */
export function discountLimitMessage(assessment: DiscountAssessment): string {
  const pedido = redondear2(assessment.discountPercent);
  const limite = redondear2(assessment.limitPercent);

  return `El descuento de ${pedido}% supera el límite permitido sin conexión (${limite}%): necesita el PIN del agente para continuar.`;
}

function normalizarLimite(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT;
  }

  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`limitPercent tiene que estar entre 0 y 100, llego ${value}`);
  }

  return value;
}

function numeroFinito(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function redondear2(value: number): number {
  return Math.round(value * 100) / 100;
}
