// Dominio del stock efectivo, los controlados y los topes anti abuso (S5, S11 /
// casos D7, D8, E1, E2, E7 y R12-topes de `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo es PURO: no abre la base, no lee la red y no mira el reloj. Recibe
// numeros ya calculados — `effectiveStock` de `repos/catalog.ts`, o sea
// `stock_server` menos las ventas locales pendientes del turno (§6.1) — y devuelve
// la decision. Asi la misma regla se prueba sin SQLite y la ruta (T8) no la
// reimplementa.
//
// Las tres decisiones que viven aqui son las que separan una venta offline legitima
// de una venta fantasma (§6.3):
// 1. Controlados: nunca por debajo de 1 unidad, ni con red ni sin ella (D7). El
//    libro de controlados no admite inventario negativo y el bloqueo es ANTES de
//    cobrar.
// 2. Stock efectivo 0 o negativo sin red: se puede vender, pero solo con
//    confirmacion explicita del cajero (E1, E7) y queda marcada de origen.
// 3. Topes por terminal: el abuso tiene firma estadistica (muchos negativos, o un
//    porcentaje alto del turno), no una sola venta (R12). El tope solo lo levanta
//    una aprobación de supervisor emitida por el gate del PIN propio del agente
//    (S18/D3).

import { isSupervisorApproval, type SupervisorApproval } from "./pin.ts";

/** Entrada de la puerta de venta. La calcula la ruta, no este modulo. */
export interface SellGateInput {
  /** El producto es controlado (libro de estupefacientes). */
  isControlled: boolean;
  /**
   * Stock efectivo = snapshot del servidor menos ventas locales pendientes.
   * No numerico (NaN/Infinity) significa SIN DATOS DE CATALOGO: no es "hay 0".
   */
  effectiveStock: number;
  /** Unidades que pide la linea (por defecto 1). */
  quantity?: number;
  /** La terminal esta operando sin red. */
  offline: boolean;
  /** El cajero ya confirmo explicitamente vender sin stock en esta linea. */
  zeroConfirmed: boolean;
}

/**
 * Decision de venta.
 * - `ok`: se puede cobrar.
 * - `needs_zero_confirmation`: falta que el cajero confirme (E1).
 * - `controlled_without_stock`: bloqueo duro, sin confirmacion posible (D7).
 * - `catalog_missing`: no hay snapshot local del producto, se fuerza la busqueda
 *   en lugar de vender a ciegas (D8).
 */
export interface SellGate {
  allowed: boolean;
  requiresConfirmation: boolean;
  reason: "ok" | "controlled_without_stock" | "needs_zero_confirmation" | "catalog_missing";
}

/**
 * ¿Se puede vender esta linea?
 *
 * Orden de las reglas (y es deliberado):
 * 1. Sin datos de catalogo no se decide nada: `NaN` no es 0. Un "no se" tratado
 *    como "hay 0" habilita la confirmacion y termina en una venta a ciegas (D8).
 * 2. Controlado con stock efectivo < 1: bloqueado, con red o sin ella, y sin
 *    ofrecer confirmacion (D7, §6.3).
 * 3. Sin red con stock efectivo <= 0: permitido solo con confirmacion explicita
 *    (E1, E7). Ya confirmado, se cobra.
 * 4. Con red manda el servidor: el descuento real es suyo y la puerta local no
 *    bloquea por stock (S2). Con red y controlado sin stock sigue bloqueado por (2).
 */
export function sellGate(input: SellGateInput): SellGate {
  const stock = input.effectiveStock;
  const quantity =
    typeof input.quantity === "number" && Number.isFinite(input.quantity) && input.quantity > 0
      ? input.quantity
      : 1;

  if (!Number.isFinite(stock)) {
    return { allowed: false, requiresConfirmation: false, reason: "catalog_missing" };
  }

  // Controlado: no puede quedar stock negativo. Vender exactamente lo disponible
  // (stock 1, cantidad 1) deja el lote en 0 y si esta permitido.
  if (input.isControlled && stock < quantity) {
    return { allowed: false, requiresConfirmation: false, reason: "controlled_without_stock" };
  }

  // Sin red: si la linea pide mas de lo disponible (incluye stock 0) exige
  // confirmacion explicita; vender exactamente el stock disponible no exige.
  if (input.offline && stock < quantity) {
    if (input.zeroConfirmed) {
      return { allowed: true, requiresConfirmation: false, reason: "ok" };
    }

    return { allowed: false, requiresConfirmation: true, reason: "needs_zero_confirmation" };
  }

  return { allowed: true, requiresConfirmation: false, reason: "ok" };
}

/**
 * TOPE por terminal de ventas con negativo en el turno (§6.3, R12): la cuarta
 * bloquea. Tres ventas mal contadas son un error de inventario; cuatro son un
 * patron.
 */
export const MAX_NEGATIVES_PER_TURN = 3;

/** TOPE por terminal de proporcion del turno que puede entrar en negativo: 15 %. */
export const MAX_NEGATIVE_RATIO_PER_TURN = 0.15;

export interface NegativeStockGuardInput {
  /** Ventas del turno que se aplicaron con stock negativo auditado. */
  negativesInTurn: number;
  /** Ventas totales del turno, incluida la que se quiere cobrar. */
  totalSalesInTurn: number;
  /** Tope de conteo por terminal. Por defecto `MAX_NEGATIVES_PER_TURN`. */
  maxNegatives?: number;
  /** Tope de proporcion (0 a 1). Por defecto `MAX_NEGATIVE_RATIO_PER_TURN`. */
  maxRatio?: number;
  /**
   * Aprobación de supervisor ya verificada con el PIN propio del agente
   * (`requireOfflinePin`, T21/S18). Solo levanta el tope anti abuso; un contador
   * corrupto sigue lanzando. Un booleano, un objeto plano o undefined NO levantan
   * el tope.
   */
  supervisorApproved?: SupervisorApproval;
}

export const NEGATIVE_STOCK_LIMIT_MESSAGE =
  "Se alcanzó el tope de ventas con stock negativo del turno: necesita el PIN del agente para continuar.";

export interface NegativeStockGuard {
  blocked: boolean;
  reason: "ok" | "max_negatives" | "max_ratio" | "supervisor_override";
  /** Mensaje para el cajero cuando el tope bloquea. */
  message?: string;
}

/**
 * Guarda anti venta fantasma del turno.
 *
 * Bloquea cuando el conteo de negativos EXCEDE el tope o cuando la proporcion los
 * excede. En el tope exacto todavia se permite: el tope es el maximo admitido, y el
 * siguiente es el que pide el PIN del agente.
 *
 * Un turno con 0 ventas no tiene proporcion: no se divide por cero y la
 * proporcion no bloquea (no existe). El tope de conteo sigue aplicando, porque un
 * negativo sin ventas es un libro inconsistente.
 *
 * Las cuentas invalidas lanzan: un contador corrupto no puede habilitar ventas.
 */
export function negativeStockGuard(input: NegativeStockGuardInput): NegativeStockGuard {
  const negatives = assertContador(input.negativesInTurn, "negativesInTurn");
  const ventas = assertContador(input.totalSalesInTurn, "totalSalesInTurn");
  const maxNegativos = assertContador(input.maxNegatives ?? MAX_NEGATIVES_PER_TURN, "maxNegatives");
  const maxRatio = input.maxRatio ?? MAX_NEGATIVE_RATIO_PER_TURN;

  if (!Number.isFinite(maxRatio) || maxRatio < 0 || maxRatio > 1) {
    throw new Error(`maxRatio tiene que ser una proporcion entre 0 y 1, llego ${maxRatio}`);
  }

  const motivo =
    negatives > maxNegativos
      ? "max_negatives"
      : ventas > 0 && negatives / ventas > maxRatio
        ? "max_ratio"
        : null;

  if (motivo === null) {
    return { blocked: false, reason: "ok" };
  }

  // S18/D3: el tope se levanta solo con una aprobación emitida por el gate del PIN
  // propio del agente offline (`requireOfflinePin`). Un booleano o un objeto plano
  // no pasan.
  if (isSupervisorApproval(input.supervisorApproved)) {
    return { blocked: false, reason: "supervisor_override" };
  }

  return { blocked: true, reason: motivo, message: NEGATIVE_STOCK_LIMIT_MESSAGE };
}

/** Resultado de sincronizar una operacion (§6.2, §7.3). */
export type SyncOutcome = "synced" | "synced_incident" | "conflict";

export interface SyncConfirmation {
  status: "applied" | "rejected_no_stock" | "conflict" | "pending";
}

/**
 * Traduce el estado REAL que devuelve el backend (§7.3) al resultado local.
 *
 * - `applied` -> `synced`: la venta coincidio y el stock quedo como estaba.
 * - `rejected_no_stock` -> `synced_incident`: el servidor no tenia stock y la venta
 *   se aplico igual con negativo auditado (S11, E2). NO es un conflicto: la plata
 *   ya esta en el cajon y el problema es del registro de stock, no de la venta.
 * - `conflict` -> `conflict`: catalogo o estado de sesion cambiaron; lo resuelve
 *   una persona desde la bandeja (§7.4).
 *
 * `pending` LANZA a proposito: no es un resultado final y clasificarlo seria
 * mentir sobre una operacion que todavia no termino. El tipo del resultado no
 * admite "sin terminar", asi que el llamador tiene que reintentar, no clasificar.
 */
export function classifySyncOutcome(confirm: SyncConfirmation): SyncOutcome {
  switch (confirm.status) {
    case "applied":
      return "synced";
    case "rejected_no_stock":
      return "synced_incident";
    case "conflict":
      return "conflict";
    case "pending":
      throw new Error(
        "no se puede clasificar una operacion pendiente: el confirm todavia no es final, hay que reintentar",
      );
    default: {
      const desconocido: string = (confirm as { status: string }).status;

      throw new Error(`estado de confirmacion desconocido: ${JSON.stringify(desconocido)}`);
    }
  }
}

function assertContador(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} tiene que ser un entero no negativo, llego ${value}`);
  }

  return value;
}
