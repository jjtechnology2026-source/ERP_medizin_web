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
  const actual = driver.get<{ stock_server_at: string | null }>(
    "SELECT stock_server_at FROM product_cache WHERE product_id = ? AND lote = ?",
    [delta.productId, delta.lote],
  );

  if (actual === undefined) return { applied: false, reason: "unknown-product" };

  if (actual.stock_server_at !== null && actual.stock_server_at > delta.ts) {
    return { applied: false, reason: "stale" };
  }

  driver.run(
    "UPDATE product_cache SET stock_server = ?, stock_server_at = ? WHERE product_id = ? AND lote = ?",
    [delta.stockAfter, delta.ts, delta.productId, delta.lote],
  );

  return { applied: true };
}
