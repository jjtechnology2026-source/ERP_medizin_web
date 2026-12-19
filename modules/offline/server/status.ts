// Estado local del turno para la UI (S2, S6, S11 / casos A3, A4, C1, C9, H4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El indicador, la bandeja y el bloqueo de cierre necesitan numeros EXACTOS de la
// cola local. Antes los deducian del bus de eventos, que es una aproximacion: una
// venta guardada por otra pestana o un rearme tras un corte de luz no aparecia.
//
// Esta lectura es local y barata: no toca el backend y la usa solo el sidecar.

import type { SqlDriver } from "../lib/db/driver.ts";
import { loadSaleIntent } from "../lib/repos/sale-intent.ts";
import { loadPendingClose } from "../lib/repos/cierre-pendiente.ts";
import { loadCloseApprovalPending } from "../lib/repos/close-approval.ts";
import { countCatalogAudit } from "../lib/repos/catalog-audit.ts";
import type {
  OfflineStatusCounts,
  OfflineTrayItem,
  OfflineTrayItemState,
  OfflineTraySnapshot,
  OfflineUncountedLot,
} from "../lib/offline-status.ts";
import { offlineReadOnly } from "./store.ts";
import { describeLeaseTrust } from "./trust-anchor.ts";
import { leaseAppVersionBlock } from "./lease.ts";

/**
 * Estados de `order_local` que la bandeja muestra.
 *
 * `synced_incident` NO entra: la venta ya volvio al backend, solo quedo marcada
 * por stock negativo. Eso se cuenta como incidente (para el conteo obligatorio
 * antes del cierre), no se muestra como fila pendiente.
 */
const TRAY_STATUSES = "('pending','syncing','conflict','rejected')";

/**
 * Una venta ya acreditada con nota de credito (`refunded`) deja de ser conflicto
 * (T27/S24). Se sigue mostrando como fila anulada mientras su devolucion este
 * pendiente de subir, para que el cajero vea que existe; cuando la devolucion se
 * sincroniza, sale de la bandeja.
 */
const REFUNDED_PENDING_TRANSACTION = `(status = 'refunded' AND EXISTS (
  SELECT 1 FROM outbox
   WHERE outbox.idempotency_key = 'devolucion:' || order_local.id
     AND outbox.state NOT IN ('done')
))`;

/** Tope de filas: la bandeja es para resolver el turno, no para auditar el ano. */
const TRAY_LIMIT = 50;

interface OrderRow {
  id: string;
  status: string;
  total: number | bigint | null;
  created_at: string | null;
  fiscal_numero_control: string | null;
  fiscal_serie: string | null;
}

interface OrderLineRow {
  product_id: string;
  lote: string;
  qty: number | bigint | null;
  price: number | bigint | null;
  total: number | bigint | null;
}

interface CountRow {
  total: number | bigint;
}

function toNumber(value: number | bigint | null | undefined): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return 0;
}

/** Traduce el estado local a lo que la UI sabe pintar. */
function trayState(status: string): OfflineTrayItemState {
  if (status === "refunded") return "refunded";
  return status === "conflict" || status === "rejected" ? "conflict" : "pending";
}

/**
 * Lee la cola y los contadores del turno.
 *
 * `counts.pending` sale del outbox (es lo que bloquea el cierre, C1); los
 * conflictos e incidentes salen de las ventas locales, que es donde el humano
 * tiene que decidir.
 */
export function readTraySnapshot(driver: SqlDriver): OfflineTraySnapshot {
  // S26/B7: el motivo del modo solo lectura es estado del proceso (lo decide el
  // arranque de la base), no una tabla.
  const readOnly = offlineReadOnly();

  try {
    return leerCola(driver, readOnly);
  } catch (error) {
    // Con la base danada una lectura puede fallar. El estado tiene que seguir
    // respondiendo igual para poder mostrar el bloqueo y el motivo, en vez de
    // caerse con un 500.
    return {
      items: [],
      counts: {
        pending: 0,
        conflicts: 0,
        incidents: 0,
        sanitaryIncidents: 0,
        zPending: 0,
        uncountedNegatives: 0,
        catalogChanges: 0,
      },
      uncountedLots: [],
      readOnly,
      saleIntent: null,
      closePending: null,
      closeApprovalPending: null,
      leaseTrust: describeLeaseTrust(driver),
      // F6/S28: sin base legible no se puede leer el `min_app_version` del lease.
      appVersionBlock: null,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

function leerCola(driver: SqlDriver, readOnly: OfflineTraySnapshot["readOnly"]): OfflineTraySnapshot {
  const filas = driver.all<OrderRow>(
    `SELECT id, status, total, created_at,
            fiscal_numero_control, fiscal_serie
       FROM order_local
      WHERE status IN ${TRAY_STATUSES} OR ${REFUNDED_PENDING_TRANSACTION}
      ORDER BY created_at ASC
      LIMIT ${TRAY_LIMIT}`,
  );

  const items: OfflineTrayItem[] = filas.map((fila) => ({
    orderId: fila.id,
    total: toNumber(fila.total),
    at: fila.created_at ?? "",
    state: trayState(fila.status),
    status: fila.status,
    // D5/T27: la UI consulta esto para ofrecer solo las salidas legales. Una
    // venta con la devolucion reservada o con nota de credito emitida no ofrece
    // ninguna de las tres.
    refundRequested:
      driver.get("SELECT seq FROM outbox WHERE idempotency_key = ? LIMIT 1", [
        `devolucion:${fila.id}`,
      ]) !== undefined,
    fiscalNumeroControl: fila.fiscal_numero_control,
    fiscalSerie: fila.fiscal_serie,
    lines: driver.all<OrderLineRow>(
      `SELECT product_id, lote, qty, price, total
         FROM order_item_local WHERE order_id = ?
        ORDER BY product_id ASC, lote ASC`,
      [fila.id],
    ).map((linea) => ({
      productId: linea.product_id,
      lote: linea.lote,
      qty: toNumber(linea.qty),
      price: toNumber(linea.price),
      total: toNumber(linea.total),
    })),
  }));

  const pendientes = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM outbox WHERE state NOT IN ('done','conflict')",
  );
  // Un conflicto de cualquier fila de la cola (Z, arqueo, transaccion, cierre)
  // bloquea el cierre igual que una venta en conflicto. Las ventas ya se cuentan
  // por order_local (el motor tambien les marca ahi el conflicto), asi que del
  // outbox solo se suman los otros tipos para no contar dos veces.
  const conflictosVentas = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM order_local WHERE status IN ('conflict','rejected')",
  );
  const conflictosOutbox = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM outbox WHERE state = 'conflict' AND kind <> 'order.created'",
  );
  const incidentes = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM order_local WHERE status = 'synced_incident'",
  );
  // E6: ventas con lote vencido marcadas al cobrar; se cuentan aunque ya se
  // hayan sincronizado, porque el incidente sanitario sigue existiendo.
  const incidentesSanitarios = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM order_local WHERE expired_lot = 1",
  );

  const uncountedLots = listUncountedNegatives(driver);

  const counts: OfflineStatusCounts = {
    pending: toNumber(pendientes?.total),
    conflicts: toNumber(conflictosVentas?.total) + toNumber(conflictosOutbox?.total),
    incidents: toNumber(incidentes?.total),
    sanitaryIncidents: toNumber(incidentesSanitarios?.total),
    zPending: countPendingZ(driver),
    uncountedNegatives: uncountedLots.length,
    // E5: diferencias de precio/stock que el ERP importo mientras el POS estaba
    // offline, auditadas al refrescar el catalogo tras reconectar.
    catalogChanges: countCatalogAudit(driver),
  };

  return {
    items,
    counts,
    uncountedLots,
    readOnly,
    // S26/B2: una venta impresa que no llego a guardarse queda como intencion
    // viva; el snapshot la expone para que la UI muestre el aviso de reconciliación.
    saleIntent: loadSaleIntent(driver),
    // C2: turno pendiente de cierre (el envio del cierre no confirmo). Mientras
    // exista, no se vende: la UI de cierre y la bandeja lo muestran.
    closePending: loadPendingClose(driver),
    // C7: cierre aceptado esperando aprobacion del supervisor.
    closeApprovalPending: loadCloseApprovalPending(driver),
    // S27/H2: de donde salio la clave publica que verifica el lease. Si es la
    // copia editable de la base, el ancla esta degradada y el snapshot lo dice.
    leaseTrust: describeLeaseTrust(driver),
    // F6/S28: corte por `min_app_version` del lease firmado, o `null` si la
    // terminal cumple el contrato. La UI lo muestra como bloqueo explicito.
    appVersionBlock: leaseAppVersionBlock(driver),
  };
}

/** Z impreso y no registrado en el backend (C9): tambien bloquea el cierre. */
export function countPendingZ(driver: SqlDriver): number {
  const fila = driver.get<CountRow>(
    "SELECT COUNT(*) AS total FROM outbox WHERE kind = 'z.report' AND state <> 'done'",
  );

  return toNumber(fila?.total);
}

interface UncountedLotRow {
  productId: string;
  lote: string | null;
  orderId: string | null;
}

/**
 * Lotes con stock negativo que siguen sin conteo fisico (§6.3, S11). Bloquean el
 * cierre: el negativo se aplica, pero alguien tiene que contar el anaquel.
 *
 * El requisito no puede evaporarse cuando la venta se sincroniza y `markSynced`
 * limpia los movimientos pendientes (S25/T28): por eso, ademas del stock efectivo
 * negativo actual, cuentan los lotes de ventas con `negative_stock = 1`
 * persistido por la compra en negativo. Solo `markLotCounted` (que escribe
 * `counted_at`) los libera.
 *
 * Es la MISMA consulta que alimenta el contador y la lista accionable de la
 * bandeja/cierre: si se separaran, el cajero podria ver un numero que no puede
 * resolver con las filas que tiene en pantalla.
 */
export function listUncountedNegatives(driver: SqlDriver): OfflineUncountedLot[] {
  const filas = driver.all<UncountedLotRow>(
    `SELECT pc.product_id AS productId,
            pc.lote AS lote,
            (SELECT o.id
               FROM order_local o
               JOIN order_item_local i ON i.order_id = o.id
              WHERE o.negative_stock = 1
                AND i.product_id = pc.product_id
                AND i.lote = pc.lote
              ORDER BY o.created_at ASC, o.id ASC
              LIMIT 1) AS orderId
       FROM product_cache pc
       LEFT JOIN (
         SELECT product_id, lote, SUM(delta) AS pendiente
           FROM stock_movement_local
          WHERE synced_at IS NULL
          GROUP BY product_id, lote
       ) m ON m.product_id = pc.product_id AND m.lote = pc.lote
      WHERE (pc.counted_at IS NULL OR pc.counted_at = '')
        AND (
          pc.stock_server + COALESCE(m.pendiente, 0) < 0
          OR EXISTS (
            SELECT 1
              FROM order_local o
              JOIN order_item_local i ON i.order_id = o.id
             WHERE o.negative_stock = 1
               AND i.product_id = pc.product_id
               AND i.lote = pc.lote
          )
        )
      ORDER BY pc.product_id ASC, pc.lote ASC`,
  );

  return filas.map((fila) => ({
    productId: fila.productId,
    lote: fila.lote ?? "",
    orderId: typeof fila.orderId === "string" && fila.orderId !== "" ? fila.orderId : null,
  }));
}

/** Contador de lotes negativos sin conteo: la lista es la unica verdad. */
export function countUncountedNegatives(driver: SqlDriver): number {
  return listUncountedNegatives(driver).length;
}
