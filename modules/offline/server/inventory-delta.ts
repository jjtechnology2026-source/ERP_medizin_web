// Consumo de los deltas de inventario que el backend publica por MQTT (S5 /
// casos E3, E4 de `odd/tasks/pos-offline-desktop.md`).
//
// El backend es el unico que escribe stock: esto es NOTIFICACION. Un delta solo
// refresca el stock del cache local para que el cajero vea el valor real de la
// otra caja sin esperar al proximo topado.
//
// Payload publicado en `inventory/delta/{pharmacy}`:
//   { product_id, lote, delta, stock_after, movimiento_id, origen, ts }

import type { SqlDriver } from "../lib/db/driver.ts";

export interface InventoryDelta {
  productId: string;
  lote: string;
  delta: number;
  stockAfter: number;
  movimientoId: string | null;
  origen: string;
  ts: string;
}

export type ApplyDeltaOutcome =
  | { applied: true }
  | { applied: false; reason: "unknown-product" | "stale" };

function texto(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numero(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Valida el mensaje. Un delta incompleto se descarta en vez de escribir stock
 * inventado: el refresco por HTTP lo corrige en el proximo topado.
 */
export function parseInventoryDelta(raw: unknown): InventoryDelta | null {
  if (raw === null || typeof raw !== "object") return null;

  const source = raw as Record<string, unknown>;
  const productId = texto(source.product_id);
  const ts = texto(source.ts);
  const stockAfter = numero(source.stock_after);
  const delta = numero(source.delta);
  const origen = texto(source.origen);

  if (productId === "" || ts === "" || stockAfter === null || delta === null || origen === "") {
    return null;
  }

  return {
    productId,
    lote: texto(source.lote),
    delta,
    stockAfter,
    movimientoId: texto(source.movimiento_id) || null,
    origen,
    ts,
  };
}

/**
 * Aplica el delta al cache local.
 *
 * No crea productos: si el producto no esta en el cache, el catalogo local esta
 * desactualizado y el proximo refresco completo lo trae. Un delta viejo (mas
 * viejo que la ultima sincronizacion del producto) se ignora para no pisar un
 * valor mas fresco.
 */
export function applyInventoryDelta(driver: SqlDriver, delta: InventoryDelta): ApplyDeltaOutcome {
  const actual = buscarProductoCcache(driver, delta);

  if (actual === null) return { applied: false, reason: "unknown-product" };

  if (actual.stock_server_at !== null && actual.stock_server_at > delta.ts) {
    return { applied: false, reason: "stale" };
  }

  driver.run(
    "UPDATE product_cache SET stock_server = ?, stock_server_at = ? WHERE product_id = ? AND lote = ?",
    [delta.stockAfter, delta.ts, actual.product_id, delta.lote],
  );

  return { applied: true };
}

/**
 * Busca la fila del cache a la que corresponde el delta.
 *
 * El backend publica `product_id` como `products:<clave>`, mientras que el
 * listado de inventario no expone el id y el cache puede tener la clave pelada
 * o el codigo de barras. Se prueba exacto, sin el prefijo `products:` y, por
 * ultimo, por codigo de barras; si no existe, el delta no crea productos.
 */
function buscarProductoCcache(
  driver: SqlDriver,
  delta: InventoryDelta,
): { product_id: string; stock_server_at: string | null } | null {
  const candidatos = candidatosDeProducto(delta.productId);
  const placeholders = candidatos.map(() => "?").join(", ");
  const porId = driver.get<{ product_id: string; stock_server_at: string | null }>(
    `SELECT product_id, stock_server_at FROM product_cache
      WHERE product_id IN (${placeholders}) AND lote = ?
      ORDER BY CASE WHEN product_id = ? THEN 0 ELSE 1 END
      LIMIT 1`,
    [...candidatos, delta.lote, delta.productId],
  );

  if (porId !== undefined) {
    return porId;
  }

  const clave = sinPrefijo(delta.productId);

  if (clave === "") {
    return null;
  }

  const porCodigo = driver.get<{ product_id: string; stock_server_at: string | null }>(
    "SELECT product_id, stock_server_at FROM product_cache WHERE bar_code = ? AND lote = ? LIMIT 1",
    [clave, delta.lote],
  );

  return porCodigo === undefined ? null : porCodigo;
}

function candidatosDeProducto(productId: string): string[] {
  const limpio = productId.trim();
  const pelado = sinPrefijo(limpio);
  const candidatos = [limpio];

  if (pelado !== "" && pelado !== limpio) {
    candidatos.push(pelado);
  }

  if (limpio !== "" && pelado === limpio) {
    candidatos.push(`products:${limpio}`);
  }

  return candidatos;
}

function sinPrefijo(productId: string): string {
  return productId.trim().replace(/^products:/i, "");
}
