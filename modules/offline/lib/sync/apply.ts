// Efectos locales de la confirmacion de sincronizacion (S2, S11 / casos A6, E2,
// D9 de `odd/tasks/pos-offline-desktop.md`).
//
// §7.3: confirmar una operacion no es solo cerrar su fila del outbox. El estado
// local del turno tiene que quedar contable:
//
// - `applied` -> la venta pasa a `synced` (o `synced_incident` si se vendio en
//   negativo, S25/T28) y sus movimientos de stock se marcan `synced_at`: ya
//   volvieron al backend y dejan de restar del stock efectivo (§6.1). Sin esto
//   una venta sincronizada seguiria descontando para siempre.
// - `rejected_no_stock` -> `synced_incident` (S11: la venta se aplico igual, con
//   negativo auditado). El backend YA la tiene, asi que el stock tambien se marca;
//   el incidente vive en la orden y en la bandeja, no en el libro de stock.
// - `conflict` -> `conflict`: el backend no la aplico (§7.4). El movimiento local
//   NO se marca, porque marcarlo escondedria el descuento real que todavia hay
//   que resolver.
// - `pending` -> nada. No es un resultado final y clasificarlo seria mentir.
//
// El wrapper NO toca las reglas de corte del motor (red, conflicto, cola vacia):
// solo aplica los efectos del confirm que el motor ya decidio. Es la pieza que T7
// dejo abierta: el motor cerraba la fila del outbox y la orden se quedaba
// `pending` para siempre.

import type { SqlDriver } from "../db/driver.ts";
import type { OutboxItem } from "../outbox/engine.ts";
import { getLocalOrder, setOrderStatus } from "../repos/orders.ts";
import { markSynced } from "../repos/catalog.ts";
import { clearPendingClose } from "../repos/cierre-pendiente.ts";
import {
  clearCloseApprovalPending,
  markCloseApprovalPending,
} from "../repos/close-approval.ts";
import { markLeaseClosed } from "../repos/lease.ts";
import type { ConfirmResult, SyncTransport } from "./engine.ts";

/**
 * Aplica el resultado final de un confirm al estado local del turno.
 *
 * Solo las filas `order.created` mueven una orden: un arqueo o una transaccion
 * confirmados no tocan ventas ni stock.
 *
 * Idempotente: repetir el mismo resultado (un rearme despues de un corte, A6)
 * vuelve a dejar los mismos valores y `markSynced` no encuentra nada pendiente.
 */
export function applyConfirmOutcome(
  driver: SqlDriver,
  item: OutboxItem,
  confirm: ConfirmResult,
  now: string,
): void {
  // §7.3: `pending` no es final. No se toca nada.
  if (confirm.status === "pending") {
    return;
  }

  // C2: el cierre pendiente se libera solo cuando el backend confirma el cierre.
  // Un conflicto (por ejemplo, sesion ya cerrada) lo deja en CIERRE_PENDIENTE
  // para que soporte lo resuelva sin reabrir la venta.
  if (item.kind === "cierre") {
    if (confirm.status === "applied") {
      clearPendingClose(driver);
      markLeaseClosed(driver, item.entityId);
      if (confirm.closeApprovalPending) {
        markCloseApprovalPending(driver, {
          sesionCajaId: item.entityId,
          at: canonical(now),
          lastError: null,
        });
      } else {
        clearCloseApprovalPending(driver);
      }
    }

    return;
  }

  // El arqueo y la transaccion no tienen orden local detras.
  if (item.kind !== "order.created") {
    return;
  }

  const at = canonical(now);
  const orden = getLocalOrder(driver, item.entityId);

  // Sin orden local no hay nada que marcar (por ejemplo, una fila de una base
  // restaurada de respaldo). No se inventa una orden: el estado del outbox ya
  // cuenta lo que paso.
  if (orden === null) {
    return;
  }

  switch (confirm.status) {
    case "applied": {
      // S25/S11: el backend publica la senal de negativo auditado en el estado
      // de la orden; se usa esa bandera (y la local como respaldo) para no perder
      // el incidente si la base local se restauro.
      const estado =
        orden.negativeStock || confirm.negativeStock === true ? "synced_incident" : "synced";
      driver.transaction(() => {
        setOrderStatus(driver, item.entityId, estado);
        marcarMovimientos(driver, item.entityId, orden.items, at);
      });
      return;
    }
    case "rejected_no_stock":
      // S11/E2: se aplico con negativo auditado. Sincronizada y con incidente.
      driver.transaction(() => {
        setOrderStatus(driver, item.entityId, "synced_incident");
        marcarMovimientos(driver, item.entityId, orden.items, at);
      });
      return;
    case "conflict":
      // §7.4: no se aplico del otro lado; el movimiento local sigue descontando
      // hasta que una persona resuelva el conflicto.
      setOrderStatus(driver, item.entityId, "conflict");
      return;
  }
}

/**
 * Envuelve el transporte del ciclo para aplicar los efectos del confirm.
 *
 * El motor sigue decidiendo todo lo demas: cuando corta por red, por conflicto o
 * porque la cola quedo vacia, el resumen es el mismo con o sin wrapper. Lo unico
 * que cambia es que, despues de un confirm final, la orden y sus movimientos
 * quedan en el estado que el backend confirmo.
 */
export function wrapTransportWithEffects(inner: SyncTransport, driver: SqlDriver): SyncTransport {
  return {
    push(item) {
      return inner.push(item);
    },
    async confirm(item, push) {
      const confirm = await inner.confirm(item, push);

      // La hora es la del efecto local (cuando se marca `synced_at`), no la del
      // intento: el motor no pasa reloj al transporte y este modulo no inventa
      // una firma distinta.
      applyConfirmOutcome(driver, item, confirm, new Date().toISOString());

      return confirm;
    },
  };
}

/**
 * Marca los movimientos de stock de la orden como devueltos al backend, linea por
 * linea (producto + lote): `markSynced` acota por `order_id` para no tocar
 * movimientos de otra venta del mismo producto.
 */
function marcarMovimientos(
  driver: SqlDriver,
  orderId: string,
  items: ReadonlyArray<{ productId: string; lote: string }>,
  now: string,
): void {
  for (const item of items) {
    markSynced(driver, item.productId, item.lote, { now, orderId });
  }
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el efecto de sincronizacion: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
