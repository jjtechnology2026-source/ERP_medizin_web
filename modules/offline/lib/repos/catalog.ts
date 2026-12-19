// Cache de catalogo e inventario local (S5, S11 / casos D7, D8, E1, E2, E7 de
// `odd/tasks/pos-offline-desktop.md`).
//
// §6.1: "breve periodo" no es eterno, es un TTL explicito. Al abrir turno con red
// se guarda el snapshot del servidor (`stock_server`) con su `ttl_at`; desde ahi
// el POS vende contra el cache.
//
// STOCK EFECTIVO = `stock_server` - ventas locales pendientes.
// Las ventas locales pendientes NO son una columna: son la suma de los
// `stock_movement_local` del producto/lote que todavia no volvieron al backend
// (`synced_at IS NULL`). Es el mismo libro que alimenta la reconciliacion de §6.2,
// asi que no hay un segundo contador que se pueda desincronizar.
//
// DINERO: `price` y `base_price` son INTEGER en unidades menores. Se rechaza un
// precio fraccionario en lugar de redondearlo: un centimo inventado descuadra el
// turno.

import type { SqlDriver, SqlValue } from "../db/driver.ts";

/** §6.1: refresco cada 5 minutos mientras haya red. */
export const DEFAULT_CATALOG_TTL_MS = 5 * 60 * 1000;

export interface CatalogProduct {
  productId: string;
  pharmacyId: string;
  /** `''` para productos sin lote. Forma parte de la clave primaria. */
  lote: string;
  barCode: string | null;
  name: string;
  price: number;
  basePrice: number;
  stockServer: number;
  /** Alícuota de IVA del producto (16, 8, 31, 0 exento). */
  vat: number;
  /** Marca del backend; `null` si el catalogo no la trajo (se bloquea solo true). */
  controlled: boolean | null;
  /**
   * Vencimiento del lote en `YYYY-MM-DD` (E6), tal como lo expone el listado del
   * backend. `null` = el lote no tiene fecha conocida (nunca se marca vencido).
   */
  vencimiento: string | null;
  stockServerAt: string | null;
  syncedAt: string;
  ttlAt: string;
}

export interface ProductUpsert {
  productId: string;
  pharmacyId: string;
  lote?: string;
  barCode?: string | null;
  name: string;
  price: number;
  basePrice: number;
  stockServer?: number;
  vat?: number;
  controlled?: boolean | null;
  /** Vencimiento del lote en `YYYY-MM-DD`; `null`/ausente = sin fecha conocida. */
  vencimiento?: string | null;
  stockServerAt?: string | null;
  syncedAt?: string;
  /** Si no viene, se calcula `synced_at + DEFAULT_CATALOG_TTL_MS`. */
  ttlAt?: string;
}

export interface LocalSaleInput {
  productId: string;
  lote?: string;
  /** Unidades vendidas, entero positivo. */
  qty: number;
  /**
   * Orden que origina el movimiento. Con `orderId` el movimiento es idempotente
   * (el id se deriva de orden+producto+lote), asi que reintentar la misma venta no
   * resta dos veces. Sin `orderId` cada llamada es un movimiento nuevo.
   */
  orderId?: string | null;
  reason?: string;
  /** Id explicito del movimiento, para reimportaciones controladas. */
  movementId?: string;
  now?: string;
}

const SELECT_COLUMNS = `
  product_id AS productId,
  pharmacy_id AS pharmacyId,
  lote,
  bar_code AS barCode,
  name,
  price,
  base_price AS basePrice,
  stock_server AS stockServer,
  vat,
  controlled,
  vencimiento,
  stock_server_at AS stockServerAt,
  synced_at AS syncedAt,
  ttl_at AS ttlAt
`;

/**
 * Guarda un lote de catalogo en UNA transaccion: o entra el snapshot completo o no
 * entra nada (un catalogo a medias es peor que un catalogo viejo).
 *
 * Devuelve cuantas filas se escribieron.
 */
export function upsertProducts(
  driver: SqlDriver,
  products: readonly ProductUpsert[],
  options: { now?: string } = {},
): number {
  return driver.transaction(() => {
    for (const product of products) {
      const lote = product.lote ?? "";
      const syncedAt = canonical(product.syncedAt ?? options.now ?? new Date().toISOString());
      const ttlAt = canonical(
        product.ttlAt ?? new Date(Date.parse(syncedAt) + DEFAULT_CATALOG_TTL_MS).toISOString(),
      );

      assertEntero(product.price, `price de ${product.productId}`);
      assertEntero(product.basePrice, `basePrice de ${product.productId}`);
      assertEntero(product.stockServer ?? 0, `stockServer de ${product.productId}`);
      const vencimiento = normalizarVencimiento(product.vencimiento);

      const vat =
        typeof product.vat === "number" && Number.isFinite(product.vat)
          ? Math.max(0, Math.round(product.vat))
          : 0;

      driver.run(
        `INSERT INTO product_cache (product_id, pharmacy_id, lote, bar_code, name, price,
           base_price, stock_server, vat, controlled, vencimiento, stock_server_at, synced_at, ttl_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(product_id, lote) DO UPDATE SET
           pharmacy_id = excluded.pharmacy_id,
           bar_code = excluded.bar_code,
           name = excluded.name,
           price = excluded.price,
           base_price = excluded.base_price,
           stock_server = excluded.stock_server,
           vat = excluded.vat,
           controlled = excluded.controlled,
           vencimiento = excluded.vencimiento,
           stock_server_at = excluded.stock_server_at,
           synced_at = excluded.synced_at,
           ttl_at = excluded.ttl_at`,
        [
          product.productId,
          product.pharmacyId,
          lote,
          product.barCode ?? null,
          product.name,
          product.price,
          product.basePrice,
          product.stockServer ?? 0,
          vat,
          product.controlled === undefined || product.controlled === null
            ? null
            : product.controlled
              ? 1
              : 0,
          vencimiento,
          product.stockServerAt ?? null,
          syncedAt,
          ttlAt,
        ],
      );
    }

    return products.length;
  });
}

type CatalogRow = Omit<CatalogProduct, "controlled"> & {
  controlled: number | boolean | null;
};

/** SQLite guarda la marca como 0/1/NULL; la interfaz publica usa booleano/null. */
function toCatalogProduct(row: CatalogRow): CatalogProduct {
  const controlled =
    row.controlled === null || row.controlled === undefined
      ? null
      : row.controlled === true || row.controlled === 1;

  return { ...row, controlled };
}

/**
 * Lotes con ese codigo de barras, ordenados por lote.
 *
 * Devuelve arreglo porque la clave del cache es `(product_id, lote)`: un mismo
 * codigo puede tener varios lotes con stock distinto y el POS necesita verlos
 * todos (E6: lote vencido, E3: otro lote se agota).
 */
export function findByBarcode(driver: SqlDriver, barCode: string): CatalogProduct[] {
  const code = typeof barCode === "string" ? barCode.trim() : "";

  if (code === "") {
    return [];
  }

  return driver
    .all<CatalogRow>(
      `SELECT ${SELECT_COLUMNS} FROM product_cache WHERE bar_code = ? ORDER BY lote ASC`,
      [code],
    )
    .map(toCatalogProduct);
}

/** Lotes cacheados de un producto, ordenados por lote. Vacio = no esta en cache (D8). */
export function findByProductId(driver: SqlDriver, productId: string): CatalogProduct[] {
  return driver
    .all<CatalogRow>(
      `SELECT ${SELECT_COLUMNS} FROM product_cache WHERE product_id = ? ORDER BY lote ASC`,
      [productId],
    )
    .map(toCatalogProduct);
}

/**
 * Filtro del catalogo local con la misma semantica que la busqueda del POS:
 * `query` busca por nombre, codigo de barras o identidad; `barCode` y `productId`
 * son coincidencias exactas. Sin filtros devuelve todo el cache.
 */
export interface CatalogSearchFilter {
  query?: string;
  barCode?: string;
  productId?: string;
  pharmacyId?: string;
}

export function searchProducts(
  driver: SqlDriver,
  filter: CatalogSearchFilter = {},
): CatalogProduct[] {
  const where: string[] = [];
  const params: SqlValue[] = [];

  const productId = filter.productId?.trim();
  if (productId) {
    where.push("product_id = ?");
    params.push(productId);
  }

  const barCode = filter.barCode?.trim();
  if (barCode) {
    where.push("bar_code = ?");
    params.push(barCode);
  }

  const pharmacyId = filter.pharmacyId?.trim();
  if (pharmacyId) {
    where.push("pharmacy_id = ?");
    params.push(pharmacyId);
  }

  const query = filter.query?.trim();
  if (query) {
    where.push(
      "(instr(lower(name), lower(?)) > 0 OR instr(lower(coalesce(bar_code, '')), lower(?)) > 0 OR instr(lower(product_id), lower(?)) > 0)",
    );
    params.push(query, query, query);
  }

  const clause = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`;

  return driver
    .all<CatalogRow>(
      `SELECT ${SELECT_COLUMNS} FROM product_cache${clause} ORDER BY product_id ASC, lote ASC`,
      params,
    )
    .map(toCatalogProduct);
}

/**
 * Fila mas reciente del cache, para decidir si el snapshot sigue fresco (§6.1).
 * `null` = nunca se descargo catalogo o la tabla quedo vacia.
 */
export function latestCatalogRow(driver: SqlDriver): CatalogProduct | null {
  const row = driver.get<CatalogRow>(
    `SELECT ${SELECT_COLUMNS} FROM product_cache ORDER BY synced_at DESC, ttl_at DESC LIMIT 1`,
  );

  return row === undefined ? null : toCatalogProduct(row);
}

/**
 * Registra una venta local: un `stock_movement_local` con `delta = -qty`.
 *
 * Escribir el movimiento (y no un contador aparte) es lo que hace que el stock
 * efectivo y la reconciliacion del backend hablen del mismo libro.
 */
export function applyLocalSale(driver: SqlDriver, input: LocalSaleInput): string {
  assertEntero(input.qty, `qty de ${input.productId}`);

  if (input.qty <= 0) {
    throw new Error(`applyLocalSale necesita una cantidad positiva, llego ${input.qty}`);
  }

  const lote = input.lote ?? "";
  const now = input.now ?? new Date().toISOString();
  const orderId = input.orderId ?? null;
  const id =
    input.movementId ??
    (orderId === null
      ? `mov:${nuevoId()}`
      : `mov:${orderId}:${input.productId}:${lote}`);

  driver.run(
    `INSERT INTO stock_movement_local (id, product_id, lote, delta, reason, order_id, created_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO NOTHING`,
    [id, input.productId, lote, -input.qty, input.reason ?? "sale", orderId, now],
  );

  return id;
}

/**
 * Stock efectivo del producto/lote: `stock_server - ventas locales pendientes`.
 *
 * Reglas exactas:
 * - Devuelve NEGATIVO cuando las ventas locales pendientes superan el snapshot.
 *   No se recorta a 0: el negativo auditado es el dato que el cierre necesita ver
 *   (S11) y esconderlo es lo que rompe el conteo (E2).
 * - Un producto que no esta en el cache local devuelve 0. El POS distingue
 *   "no existe" de "hay 0" con `findByProductId`, porque no son la misma decision
 *   (D8 vs D7/E1).
 * - Un `stock_movement_local` con `synced_at` puesto ya volvio al backend y no se
 *   resta: el snapshot nuevo ya lo incluye.
 */
export function effectiveStock(driver: SqlDriver, productId: string, lote = ""): number {
  const row = driver.get<{ stockServer: number }>(
    "SELECT stock_server AS stockServer FROM product_cache WHERE product_id = ? AND lote = ?",
    [productId, lote],
  );

  if (row === undefined) {
    return 0;
  }

  const pending = driver.get<{ total: number | null }>(
    `SELECT sum(delta) AS total FROM stock_movement_local
      WHERE product_id = ? AND lote = ? AND synced_at IS NULL`,
    [productId, lote],
  );

  // `sum(delta)` es el saldo local: las ventas entran negativas.
  return row.stockServer + (pending?.total ?? 0);
}

/**
 * §6.1: el cache sigue fresco hasta que vence `ttl_at` O la ventana pedida
 * (`ttlMs` desde `synced_at`), lo que llegue primero. Dos relojes, dos motivos:
 * `ttl_at` lo fija quien descargo el snapshot y `ttlMs` la politica de refresco
 * del turno.
 */
export function isCatalogFresh(
  row: CatalogProduct | null | undefined,
  nowIso: string,
  ttlMs: number,
): boolean {
  if (!row) {
    return false;
  }

  const now = Date.parse(nowIso);
  const syncedAt = Date.parse(row.syncedAt);
  const ttlAt = Date.parse(row.ttlAt);
  const ventana = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CATALOG_TTL_MS;

  if (Number.isNaN(now) || Number.isNaN(syncedAt)) {
    return false;
  }

  const porVentana = syncedAt + ventana;
  const limite = Number.isNaN(ttlAt) ? porVentana : Math.min(ttlAt, porVentana);

  return now < limite;
}

/**
 * Marca como sincronizados los movimientos locales pendientes de un
 * producto/lote: el backend ya los tiene, asi que dejan de restar del stock
 * efectivo (§6.2).
 *
 * `orderId` acota el marcado a una sola orden. Devuelve cuantos movimientos se
 * marcaron.
 *
 * Ojo: esto NO refresca el snapshot. El `stock_server` nuevo entra por
 * `upsertProducts` y la frescura del cache la dice `isCatalogFresh`.
 */
/**
 * Marca un lote como contado fisicamente (§6.3, S11).
 *
 * El stock negativo se aplica igual; lo que se registra es que alguien miro el
 * anaquel. A partir de ahi el lote deja de bloquear el cierre.
 */
export function markLotCounted(
  driver: SqlDriver,
  productId: string,
  lote = "",
  now = new Date().toISOString(),
): number {
  driver.run(
    "UPDATE product_cache SET counted_at = ? WHERE product_id = ? AND lote = ?",
    [now, productId, lote],
  );

  const fila = driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM product_cache WHERE product_id = ? AND lote = ? AND counted_at = ?",
    [productId, lote, now],
  );

  return fila === undefined ? 0 : fila.total;
}

export function markSynced(
  driver: SqlDriver,
  productId: string,
  lote = "",
  options: { now?: string; orderId?: string } = {},
): number {
  const now = options.now ?? new Date().toISOString();

  return driver.transaction(() => {
    const where =
      options.orderId === undefined
        ? { sql: "product_id = ? AND lote = ? AND synced_at IS NULL", params: [productId, lote] }
        : {
            sql: "product_id = ? AND lote = ? AND order_id = ? AND synced_at IS NULL",
            params: [productId, lote, options.orderId],
          };

    const pending = driver.get<{ total: number }>(
      `SELECT count(*) AS total FROM stock_movement_local WHERE ${where.sql}`,
      where.params,
    );
    const total = pending === undefined ? 0 : pending.total;

    if (total === 0) {
      return 0;
    }

    driver.run(`UPDATE stock_movement_local SET synced_at = ? WHERE ${where.sql}`, [
      now,
      ...where.params,
    ]);

    return total;
  });
}

function assertEntero(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} tiene que ser un entero en unidades menores, llego ${value}`);
  }
}

/**
 * E6: el vencimiento se guarda como `YYYY-MM-DD` y nada mas. Un valor vacio, no
 * textual o con basura alrededor es "sin fecha" (`null`): inventar una fecha
 * marcaria lotes vigentes o escondaria lotes vencidos.
 */
export function normalizarVencimiento(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const dia = value.trim().slice(0, 10);

  return /^\d{4}-\d{2}-\d{2}$/.test(dia) ? dia : null;
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el catalogo: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}

function nuevoId(): string {
  return globalThis.crypto.randomUUID();
}
