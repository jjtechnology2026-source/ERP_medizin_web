// Auditoria de diferencias de catalogo al reconectar (caso E5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Mientras el POS esta offline, el ERP puede importar precios y stock nuevos. Al
// refrescar el catalogo tras reconectar, la diferencia contra el cache local se
// registra con sus dos lados (precio y stock locales vs. del servidor) y la fecha
// de deteccion, para que el cajero o el supervisor vean que el ERP cambio
// mientras la caja estaba sin red. Las ventas ya cobradas no se tocan.
//
// DINERO: `local_price` y `server_price` son INTEGER en unidades menores, igual
// que `product_cache.price`.

import type { SqlDriver } from "../db/driver.ts";

export interface CatalogAuditChange {
  productId: string;
  lote?: string;
  /** Precio que tenia el cache local, en unidades menores. */
  localPrice: number;
  /** Stock del servidor que tenia el cache local. */
  localStock: number;
  /** Precio que trajo la descarga nueva, en unidades menores. */
  serverPrice: number;
  /** Stock que trajo la descarga nueva. */
  serverStock: number;
  /** ISO-8601 de cuando se detecto la diferencia. */
  detectedAt: string;
}

export interface CatalogAuditRow {
  id: number;
  productId: string;
  lote: string;
  localPrice: number;
  localStock: number;
  serverPrice: number;
  serverStock: number;
  detectedAt: string;
}

const SELECT_COLUMNS = `
  id,
  product_id AS productId,
  lote,
  local_price AS localPrice,
  local_stock AS localStock,
  server_price AS serverPrice,
  server_stock AS serverStock,
  detected_at AS detectedAt
`;

/** Guarda las diferencias detectadas en UNA transaccion. Devuelve cuantas filas escribio. */
export function recordCatalogChanges(
  driver: SqlDriver,
  changes: readonly CatalogAuditChange[],
): number {
  if (!Array.isArray(changes) || changes.length === 0) {
    return 0;
  }

  return driver.transaction(() => {
    let escritas = 0;

    for (const change of changes) {
      const productId = typeof change.productId === "string" ? change.productId.trim() : "";

      if (productId === "") {
        throw new Error("recordCatalogChanges necesita el producto de cada diferencia");
      }

      assertEntero(change.localPrice, `localPrice de ${productId}`);
      assertEntero(change.localStock, `localStock de ${productId}`);
      assertEntero(change.serverPrice, `serverPrice de ${productId}`);
      assertEntero(change.serverStock, `serverStock de ${productId}`);

      const detectedAt = canonical(change.detectedAt);

      driver.run(
        `INSERT INTO catalog_audit (product_id, lote, local_price, local_stock,
           server_price, server_stock, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          productId,
          change.lote ?? "",
          change.localPrice,
          change.localStock,
          change.serverPrice,
          change.serverStock,
          detectedAt,
        ],
      );

      escritas += 1;
    }

    return escritas;
  });
}

/** Ultimas diferencias detectadas, de la mas reciente a la mas vieja. */
export function listCatalogAudit(driver: SqlDriver, limit = 50): CatalogAuditRow[] {
  const rows = Math.max(0, Math.trunc(Number.isFinite(limit) ? limit : 0));

  return driver
    .all<CatalogAuditRow>(
      `SELECT ${SELECT_COLUMNS} FROM catalog_audit ORDER BY detected_at DESC, id DESC LIMIT ?`,
      [rows],
    )
    .map((fila) => ({ ...fila }));
}

/** Cuantas diferencias de catalogo quedaron auditadas (lo que muestra el snapshot). */
export function countCatalogAudit(driver: SqlDriver): number {
  const fila = driver.get<{ total: number | bigint }>(
    "SELECT COUNT(*) AS total FROM catalog_audit",
  );
  const total = fila?.total;

  if (typeof total === "bigint") {
    return Number(total);
  }

  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

function assertEntero(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} tiene que ser un entero en unidades menores, llego ${value}`);
  }
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en la auditoria de catalogo: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
