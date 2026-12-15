// Conteo fisico de un lote con stock negativo (§6.3, S11/S25).
//
// La ruta `/api/offline` con `url: COUNT_PATH` entra aca. Se separa de la ruta
// Next para probar contra SQLite real la validacion, la escritura y el efecto en
// el snapshot sin levantar Next ni next-auth.

import type { SqlDriver } from "../lib/db/driver.ts";
import { markLotCounted } from "../lib/repos/catalog.ts";
import { checkWriteAllowed } from "./store.ts";

export interface CountLotResult {
  status: number;
  body: unknown;
}

/**
 * Marca un lote como contado fisicamente. Es local: el conteo se hace en el
 * anaquel, no en el backend. Un lote inexistente responde `counted: false` sin
 * inventar filas; la falta de producto es un 400 que no toca la base.
 */
export function markLotCountedRequest(
  driver: SqlDriver,
  data: unknown,
  now: string = new Date().toISOString(),
): CountLotResult {
  const cuerpo = (typeof data === "object" && data !== null ? data : {}) as {
    productId?: unknown;
    lote?: unknown;
  };

  const productId = typeof cuerpo.productId === "string" ? cuerpo.productId.trim() : "";
  const lote = typeof cuerpo.lote === "string" ? cuerpo.lote : "";

  if (productId === "") {
    return {
      status: 400,
      body: { success: false, offline: true, message: "falta el producto" },
    };
  }

  // S26/B7/B8: marcar un lote como contado es una escritura local.
  const rechazo = checkWriteAllowed();

  if (rechazo !== null) {
    return {
      status: rechazo.status,
      body: {
        success: false,
        offline: true,
        code: rechazo.code,
        message: rechazo.message,
      },
    };
  }

  const marcados = markLotCounted(driver, productId, lote, now);

  return {
    status: 200,
    body: { success: true, offline: true, data: { counted: marcados > 0 } },
  };
}
