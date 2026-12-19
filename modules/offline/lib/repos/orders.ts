// Ventas locales (S2, S7 / casos A5, B1, B9, D1, D2, D12 de
// `odd/tasks/pos-offline-desktop.md`).
//
// §5: la unidad atomica del POS es la VENTA COMPLETA. `createLocalOrder` escribe
// orden + lineas + movimientos de stock + movimientos de caja en UNA transaccion
// (`driver.transaction`): un corte de luz deja la venta entera o nada (B1).
//
// `order_local.id` es `ORD-<ULID>` y es tambien la clave de idempotencia del
// backend (§7.2): el mismo id no se puede cobrar dos veces (D12).
//
// DINERO: `total`, `price`, `total` por linea y los montos de caja son INTEGER en
// unidades menores. `rate` es TEXT decimal exacto (la tasa congelada al abrir
// turno, D2).

import type { SqlDriver } from "../db/driver.ts";
import { openField, sealField } from "../db/field-crypto.ts";
import { addCashMovement } from "./cash-ledger.ts";

/** Estados de la venta local (§5.1). */
export type LocalOrderStatus =
  | "draft"
  | "pending"
  | "syncing"
  | "synced"
  | "synced_incident"
  | "conflict"
  | "rejected"
  /**
   * Estado terminal de una venta en conflicto que ya existe en el backend y fue
   * acreditada con una nota de credito (T27/S24). No vuelve a sincronizarse y
   * `completarVenta`/`sustituirLinea` la siguen rechazando por `tieneDevolucion`.
   */
  | "refunded";

export const LOCAL_ORDER_STATUSES: readonly LocalOrderStatus[] = [
  "draft",
  "pending",
  "syncing",
  "synced",
  "synced_incident",
  "conflict",
  "rejected",
  "refunded",
];

export interface LocalOrderItemInput {
  productId: string;
  lote?: string;
  /** Unidades enteras. */
  qty: number;
  price: number;
  /** Si no viene, `qty * price`. */
  total?: number;
}

export interface LocalOrderItem {
  productId: string;
  lote: string;
  qty: number;
  price: number;
  total: number;
}

export interface LocalOrderPaymentInput {
  metodo: string;
  moneda: string;
  montoOriginal: number;
  montoVes: number;
  /** Si no viene, la tasa congelada de la orden. */
  tasa?: string;
  deviceTime?: string;
}

export interface LocalOrderInput {
  /** `ORD-<ULID>`. Tambien la clave de idempotencia (D12). */
  id: string;
  sesionCajaId: string;
  agentId: string;
  total: number;
  currency: string;
  /** Tasa congelada al abrir turno, TEXT decimal (D1, D2). */
  rate: string;
  items: readonly LocalOrderItemInput[];
  payments?: readonly LocalOrderPaymentInput[];
  status?: LocalOrderStatus;
  /** Body exacto de la orden para el backend. */
  payload?: unknown;
  fiscalNumeroControl?: string | null;
  fiscalSerie?: string | null;
  /** La venta entro con stock efectivo <= 0 (tope anti abuso R12). */
  negativeStock?: boolean;
  /**
   * E6: la venta incluyo un lote vencido según la fecha local. La venta se
   * aplica igual; esta marca es la bandera de incidente sanitario.
   */
  expiredLot?: boolean;
  deviceTime?: string;
  createdAt?: string;
}

export interface LocalOrder {
  id: string;
  sesionCajaId: string;
  agentId: string;
  total: number;
  currency: string;
  rate: string;
  fiscalNumeroControl: string | null;
  fiscalSerie: string | null;
  deviceTime: string;
  serverTime: string | null;
  status: LocalOrderStatus;
  negativeStock: boolean;
  expiredLot: boolean;
  payload: unknown;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  items: LocalOrderItem[];
}

const SELECT_COLUMNS = `
  id,
  sesion_caja_id AS sesionCajaId,
  agent_id AS agentId,
  total,
  currency,
  rate,
  fiscal_numero_control AS fiscalNumeroControl,
  fiscal_serie AS fiscalSerie,
  device_time AS deviceTime,
  server_time AS serverTime,
  status,
  negative_stock AS negativeStock,
  expired_lot AS expiredLot,
  payload_json AS payloadJson,
  attempt_count AS attemptCount,
  last_error AS lastError,
  created_at AS createdAt
`;

type OrderRow = Omit<LocalOrder, "payload" | "items" | "negativeStock" | "expiredLot"> & {
  payloadJson: string;
  negativeStock: number | boolean;
  expiredLot: number | boolean | null;
};

export interface OrderStatusExtra {
  lastError?: string | null;
  serverTime?: string | null;
  attemptCount?: number;
  fiscalNumeroControl?: string | null;
  fiscalSerie?: string | null;
}

/**
 * Guarda la venta completa: orden, lineas, movimientos de stock y de caja.
 *
 * Todo en una transaccion. Si cualquier insercion falla (una linea repetida, una
 * clave foranea, un pago mal formado), no queda NADA escrito y la venta no se
 * puede cobrar: el cobro se hace DESPUES de que esto vuelva (A5, D11).
 *
 * Los pagos con el mismo (metodo, moneda) se agregan antes de escribir: el libro
 * de caja guarda un movimiento por metodo y moneda, que es la unidad con la que se
 * hace el arqueo.
 */
export function createLocalOrder(driver: SqlDriver, input: LocalOrderInput): LocalOrder {
  assertTexto(input.id, "id");
  assertTexto(input.sesionCajaId, "sesionCajaId");
  assertTexto(input.agentId, "agentId");
  assertTexto(input.currency, "currency");
  assertTexto(input.rate, "rate");
  assertEntero(input.total, "total");
  assertNoNegativo(input.total, "total");

  const createdAt = canonical(input.createdAt ?? new Date().toISOString());
  const deviceTime = canonical(input.deviceTime ?? createdAt);
  const status = input.status ?? "pending";

  if (!LOCAL_ORDER_STATUSES.includes(status)) {
    throw new Error(`estado de orden desconocido: ${JSON.stringify(status)}`);
  }

  return driver.transaction(() => {
    driver.run(
      `INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate,
         fiscal_numero_control, fiscal_serie, device_time, server_time, status, negative_stock,
         expired_lot, payload_json, attempt_count, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, NULL, ?)`,
      [
        input.id,
        input.sesionCajaId,
        input.agentId,
        input.total,
        input.currency,
        input.rate,
        input.fiscalNumeroControl ?? null,
        input.fiscalSerie ?? null,
        deviceTime,
        status,
        input.negativeStock === true ? 1 : 0,
        input.expiredLot === true ? 1 : 0,
        sealField(driver, JSON.stringify(input.payload ?? null)),
        createdAt,
      ],
    );

    for (const item of input.items) {
      const lote = item.lote ?? "";
      const total = item.total ?? item.qty * item.price;

      assertTexto(item.productId, "productId de la linea");
      assertEntero(item.qty, `qty de ${item.productId}`);
      assertEntero(item.price, `price de ${item.productId}`);
      assertEntero(total, `total de ${item.productId}`);
      assertNoNegativo(total, `total de ${item.productId}`);

      // Una linea repetida (mismo producto y lote) rompe la PK: es un error del
      // llamador y, dentro de la transaccion, revierte la venta completa (B1).
      driver.run(
        "INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)",
        [input.id, item.productId, lote, item.qty, pricePositivo(item.price), total],
      );

      // El movimiento de stock se deriva de la linea: mismo id en un reintento.
      driver.run(
        `INSERT INTO stock_movement_local (id, product_id, lote, delta, reason, order_id, created_at, synced_at)
         VALUES (?, ?, ?, ?, 'sale', ?, ?, NULL)`,
        [`mov:${input.id}:${item.productId}:${lote}`, item.productId, lote, -item.qty, input.id, createdAt],
      );
    }

    for (const payment of agregarPagos(input.payments ?? [])) {
      addCashMovement(driver, {
        sesionCajaId: input.sesionCajaId,
        orderId: input.id,
        tipo: "venta",
        metodo: payment.metodo,
        moneda: payment.moneda,
        montoOriginal: payment.montoOriginal,
        montoVes: payment.montoVes,
        tasa: payment.tasa ?? input.rate,
        deviceTime: payment.deviceTime ?? deviceTime,
      });
    }

    const stored = getLocalOrder(driver, input.id);

    if (stored === null) {
      throw new Error(`la orden ${input.id} no se guardo`);
    }

    return stored;
  });
}

/** Venta local con sus lineas, o `null` si no existe. */
export function getLocalOrder(driver: SqlDriver, id: string): LocalOrder | null {
  const row = driver.get<OrderRow>(`SELECT ${SELECT_COLUMNS} FROM order_local WHERE id = ?`, [id]);

  if (row === undefined) {
    return null;
  }

  return toOrder(driver, row);
}

/**
 * Cambia el estado de la venta y, opcionalmente, los campos de sincronizacion.
 *
 * Pasar a `syncing` incrementa `attempt_count` (salvo que `extra.attemptCount` lo
 * fije), que es el contador que el POS muestra y que usa el backoff de T7.
 *
 * Mover una orden inexistente es un bug, no un no-op: lanza.
 */
export function setOrderStatus(
  driver: SqlDriver,
  id: string,
  status: LocalOrderStatus,
  extra: OrderStatusExtra = {},
): void {
  if (!LOCAL_ORDER_STATUSES.includes(status)) {
    throw new Error(`estado de orden desconocido: ${JSON.stringify(status)}`);
  }

  driver.transaction(() => {
    const row = driver.get<{ attemptCount: number }>(
      "SELECT attempt_count AS attemptCount FROM order_local WHERE id = ?",
      [id],
    );

    if (row === undefined) {
      throw new Error(`la orden ${id} no existe: no se puede pasar a ${status}`);
    }

    const attempts = extra.attemptCount ?? (status === "syncing" ? row.attemptCount + 1 : row.attemptCount);

    driver.run(
      `UPDATE order_local
          SET status = ?,
              attempt_count = ?,
              last_error = coalesce(?, last_error),
              server_time = coalesce(?, server_time),
              fiscal_numero_control = coalesce(?, fiscal_numero_control),
              fiscal_serie = coalesce(?, fiscal_serie)
        WHERE id = ?`,
      [
        status,
        attempts,
        extra.lastError ?? null,
        extra.serverTime ?? null,
        extra.fiscalNumeroControl ?? null,
        extra.fiscalSerie ?? null,
        id,
      ],
    );
  });
}

/** Ventas en un estado, en orden de ocurrencia (`created_at`, luego `id`). */
export function listByStatus(driver: SqlDriver, status: LocalOrderStatus): LocalOrder[] {
  return driver
    .all<OrderRow>(
      `SELECT ${SELECT_COLUMNS} FROM order_local WHERE status = ? ORDER BY created_at ASC, id ASC`,
      [status],
    )
    .map((row) => toOrder(driver, row));
}

export function countByStatus(driver: SqlDriver, status: LocalOrderStatus): number {
  const row = driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM order_local WHERE status = ?",
    [status],
  );

  return row === undefined ? 0 : row.total;
}

function toOrder(driver: SqlDriver, row: OrderRow): LocalOrder {
  const items = driver.all<LocalOrderItem>(
    `SELECT product_id AS productId, lote, qty, price, total
       FROM order_item_local WHERE order_id = ? ORDER BY product_id ASC, lote ASC`,
    [row.id],
  );

  return {
    id: row.id,
    sesionCajaId: row.sesionCajaId,
    agentId: row.agentId,
    total: row.total,
    currency: row.currency,
    rate: row.rate,
    fiscalNumeroControl: row.fiscalNumeroControl,
    fiscalSerie: row.fiscalSerie,
    deviceTime: row.deviceTime,
    serverTime: row.serverTime,
    status: row.status,
    negativeStock: row.negativeStock === true || row.negativeStock === 1,
    expiredLot: row.expiredLot === true || row.expiredLot === 1,
    payload: parseJson(openField(driver, row.payloadJson)),
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    createdAt: row.createdAt,
    items,
  };
}

/**
 * Agrega los pagos del mismo (metodo, moneda). El arqueo cuenta por metodo y
 * moneda, asi que dos lineas iguales del mismo cobro mixto son una sola.
 */
function agregarPagos(payments: readonly LocalOrderPaymentInput[]): LocalOrderPaymentInput[] {
  const byKey = new Map<string, LocalOrderPaymentInput>();

  for (const payment of payments) {
    assertTexto(payment.metodo, "metodo del pago");
    assertTexto(payment.moneda, "moneda del pago");
    assertEntero(payment.montoOriginal, `montoOriginal de ${payment.metodo}`);
    assertEntero(payment.montoVes, `montoVes de ${payment.metodo}`);
    assertNoNegativo(payment.montoOriginal, `montoOriginal de ${payment.metodo}`);
    assertNoNegativo(payment.montoVes, `montoVes de ${payment.metodo}`);

    const key = `${payment.metodo}:${payment.moneda}`;
    const previous = byKey.get(key);

    if (previous === undefined) {
      byKey.set(key, { ...payment });
      continue;
    }

    byKey.set(key, {
      ...previous,
      montoOriginal: previous.montoOriginal + payment.montoOriginal,
      montoVes: previous.montoVes + payment.montoVes,
    });
  }

  return [...byKey.values()];
}

function pricePositivo(value: number): number {
  if (value < 0) {
    throw new Error(`price no puede ser negativo, llego ${value}`);
  }

  return value;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertTexto(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`createLocalOrder necesita ${label} no vacio, llego ${JSON.stringify(value)}`);
  }
}

function assertNoNegativo(value: number, label: string): void {
  if (value < 0) {
    throw new Error(`${label} no puede ser negativo, llego ${value}`);
  }
}

function assertEntero(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} tiene que ser un entero en unidades menores, llego ${value}`);
  }
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en la orden: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
