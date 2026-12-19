// Estado de la UI offline: indicador, aviso de "guardada local" y bandeja (S2, S11
// / casos A3, A4, C1, E2, H4 de `odd/tasks/pos-offline-desktop.md`).
//
// POR QUE UN REDUCTOR PURO: los tres componentes miran lo mismo (¿hay red? ¿que
// falta subir? ¿hay incidentes?) y no pueden decidirlo cada uno por su cuenta. El
// estado se deriva del bus de eventos con una funcion pura, asi la UI se prueba sin
// navegador y sin base.
//
// QUE ES APROXIMADO Y POR QUE: el estado REAL de la cola lo sabe el sidecar (es el
// unico escritor de SQLite, §5). Hasta que exista la lectura local de la cola, el
// contador se arma con lo que la UI alcanzo a ver: las ventas locales que pasaron
// por el interceptor y los resumenes de sincronizacion. Cuando esa lectura exista,
// `registerOfflineTrayReader` + `mergeTraySnapshot` reemplazan los numeros por los
// reales sin tocar ningun componente.
//
// LO QUE ESTE MODULO NUNCA HACE: leer la red. El lector es local; si no hay lector
// registrado no hay lectura, y en web no hay ni estado.

import type { OfflineEvent } from "./offline-events.ts";
import type { SyncCycleSummary } from "./sync/engine.ts";

/** Estado de una fila de la bandeja. */
export type OfflineTrayItemState = "pending" | "conflict" | "refunded";

/** Linea de una venta local tal como la necesita la bandeja. */
export interface OfflineTrayLine {
  productId: string;
  lote: string;
  qty: number;
  price: number;
  total: number;
}

/** Una venta del turno que todavia no volvio al backend. */
/**
 * Lote con stock negativo auditado que todavia no tiene conteo fisico (§6.3,
 * S11). Es la fila accionable que destraba el cierre: el cajero confirma que
 * conto ese lote y `uncountedNegatives` baja.
 */
export interface OfflineUncountedLot {
  productId: string;
  lote: string;
  /** Orden local que dejo el lote en negativo, si se conoce. */
  orderId: string | null;
}

export interface OfflineTrayItem {
  orderId: string;
  /** Unidades menores (centimos), como toda la base local. */
  total: number;
  /** ISO-8601 de cuando se guardo local. */
  at: string;
  state: OfflineTrayItemState;
  /** Estado real de `order_local` (las salidas legales dependen de el). */
  status?: string;
  fiscalNumeroControl?: string | null;
  fiscalSerie?: string | null;
  /** La venta ya tiene la devolucion reservada o con nota de credito emitida (D5). */
  refundRequested?: boolean;
  lines?: OfflineTrayLine[];
}

export interface OfflineStatusCounts {
  /** Operaciones del turno sin sincronizar (bloquea el cierre, C1). */
  pending: number;
  /** Conflictos sin resolver (H4). */
  conflicts: number;
  /** Ventas aplicadas con stock negativo auditado (S11, E2). */
  incidents: number;
  /** E6: ventas registradas con lote vencido (incidente sanitario). */
  sanitaryIncidents?: number;
  /** Z impreso y no registrado (C9): tambien bloquea el cierre. */
  zPending?: number;
  /** Lotes con stock negativo sin conteo fisico (§6.3). */
  uncountedNegatives?: number;
  /** Diferencias de precio/stock que el ERP importo mientras el POS estaba offline (E5). */
  catalogChanges?: number;
}

/**
 * Turno pendiente de cierre (C2): el cierre se inicio y su envio no confirmo.
 * Mientras exista, no se vende: solo se sincroniza y se reintenta el cierre.
 */
export interface OfflineClosePendingInfo {
  sesionCajaId: string;
  startedAt: string;
  lastError: string | null;
}

import type { PendingCloseApproval } from "./close-approval.ts";

/** Aviso que hay que mostrarle al cajero. */
export type OfflineNotice =
  | { kind: "needs-internet"; operation: string }
  | { kind: "no-session" };

/**
 * Motivo del modo solo lectura (S26 / caso B7): la base local fallo
 * `integrity_check` al arrancar. Se puede consultar y exportar el turno, no cobrar.
 */
export interface OfflineReadOnlyInfo {
  code: string;
  message: string;
  details?: string[];
}

/**
 * Venta impresa que no llego a persistir (S26 / caso B2). Mientras exista, la
 * terminal bloquea ventas nuevas hasta enlazarla o descartarla con un motivo.
 */
export interface OfflineSaleIntentInfo {
  orderId: string;
  agentId: string;
  createdAt: string;
}

export interface OfflineStatus {
  /** La terminal esta sin red (A3). */
  offline: boolean;
  /** Hay un ciclo de sincronizacion con trabajo pendiente (§7.1). */
  syncing: boolean;
  notice: OfflineNotice | null;
  /** Ventas locales observadas, en orden FIFO (lo mas viejo primero). */
  items: OfflineTrayItem[];
  counts: OfflineStatusCounts;
  /** Lotes negativos que siguen esperando conteo fisico (S11). */
  uncountedLots?: OfflineUncountedLot[];
  /** Ultimo ciclo de sincronizacion que llego a correr. */
  lastSyncAt: string | null;
  /** Base local en modo solo lectura (B7), o `null` si esta sana. */
  readOnly?: OfflineReadOnlyInfo | null;
  /** Comprobante impreso sin venta registrada (B2), o `null` si no hay. */
  saleIntent?: OfflineSaleIntentInfo | null;
  /** Turno pendiente de cierre (C2), o `null` si el turno sigue abierto. */
  closePending?: OfflineClosePendingInfo | null;
  /** Cierre aceptado pendiente de aprobación del supervisor (C7). */
  closeApprovalPending?: PendingCloseApproval | null;
  /** Ancla de confianza de la clave del lease (S27/H2). */
  leaseTrust?: OfflineLeaseTrust | null;
  /** Corte por `min_app_version` del lease firmado (S28/F6), o `null` si cumple. */
  appVersionBlock?: OfflineAppVersionBlock | null;
}

/**
 * Bloqueo de la terminal por `min_app_version` (S28 / caso F6): la aplicacion es
 * anterior al minimo que exige el lease firmado. La terminal no vende sin red
 * hasta actualizar.
 */
export interface OfflineAppVersionBlock {
  code: string;
  requiredVersion: string;
  currentVersion: string;
  message: string;
}

/**
 * De donde salio la clave publica que verifica el lease (S27/H2).
 * `degraded: true` = solo la copia editable de la base (o ninguna).
 */
export interface OfflineLeaseTrust {
  source: "env" | "file" | "db" | "none";
  degraded: boolean;
}

export interface OfflineStatusView {
  key: "online" | "offline" | "syncing";
  label: string;
  detail: string;
}

/** Ultimo ciclo de sincronizacion que corrio en el sidecar. */
export interface OfflineLastSync {
  summary: SyncCycleSummary | null;
  at: string | null;
}

/** Snapshot de la cola local, tal como lo entrega el lector del sidecar. */
export interface OfflineTraySnapshot {
  items: OfflineTrayItem[];
  counts: OfflineStatusCounts;
  /** Lotes negativos sin conteo fisico, con producto/lote/orden (S11). */
  uncountedLots?: OfflineUncountedLot[];
  /** Ultimo resumen del loop de sync del sidecar (D11, S21). */
  lastSync?: OfflineLastSync;
  /** Motivo del modo solo lectura (B7), o `null`. */
  readOnly?: OfflineReadOnlyInfo | null;
  /** Intencion de venta sin resolver (B2), o `null`. */
  saleIntent?: OfflineSaleIntentInfo | null;
  /** Turno pendiente de cierre (C2), o `null`. */
  closePending?: OfflineClosePendingInfo | null;
  /** Cierre aceptado pendiente de aprobación del supervisor (C7), o `null`. */
  closeApprovalPending?: PendingCloseApproval | null;
  /** Ancla de confianza de la clave del lease (S27/H2). */
  leaseTrust?: OfflineLeaseTrust;
  /** Corte por `min_app_version` del lease firmado (S28/F6), o `null`. */
  appVersionBlock?: OfflineAppVersionBlock | null;
  /** La lectura de la cola fallo (base danada): el snapshot viene vacio y lo dice. */
  readError?: string;
}

/**
 * Lectura de la cola local. Es un puerto, no una llamada: la UI no habla con
 * SQLite ni con la red, y el proveedor se registra una sola vez.
 */
export type OfflineTrayReader = () => Promise<OfflineTraySnapshot | null>;

let trayReader: OfflineTrayReader | null = null;

/**
 * Registra (o quita, con `null`) la lectura local de la cola.
 *
 * TODO(T11/T7): el sidecar todavia no expone la cola local al WebView (la ruta
 * `/api/offline` solo resuelve escrituras y lecturas del turno, y el comando de
 * estado es de la tarea del ejecutable). Cuando exista, se registra aca y el
 * indicador, la bandeja y el bloqueo de cierre pasan a numeros exactos sin
 * cambios de UI. Hasta entonces el estado sale del bus.
 */
export function registerOfflineTrayReader(reader: OfflineTrayReader | null): void {
  trayReader = typeof reader === "function" ? reader : null;
}

/**
 * Lee la cola local, o `null` si no hay lector o el lector fallo.
 *
 * Un lector roto no puede romper el indicador: el sondeo se repite en el proximo
 * ciclo y el estado del bus sigue en pie.
 */
export async function readOfflineTraySnapshot(): Promise<OfflineTraySnapshot | null> {
  if (trayReader === null) {
    return null;
  }

  try {
    return await trayReader();
  } catch {
    return null;
  }
}

export function emptyOfflineStatus(): OfflineStatus {
  return {
    offline: false,
    syncing: false,
    notice: null,
    items: [],
    counts: { pending: 0, conflicts: 0, incidents: 0 },
    lastSyncAt: null,
    readOnly: null,
    saleIntent: null,
    closeApprovalPending: null,
  };
}

/**
 * Aplica un evento del bus al estado y devuelve uno NUEVO.
 *
 * Reglas (y son deliberadas):
 * - La venta local marca sin conexion: una venta solo se guarda local cuando no hay
 *   red (A3, S2). El mismo `orderId` no se cuenta dos veces (D12).
 * - `sync-result` cierra primero lo mas viejo (la cola es FIFO, §7.1) y solo deja
 *   de estar "sin conexion" si el ciclo no corto por red. `stoppedBy: "max"` deja
 *   trabajo en la cola, asi que el indicador sigue en "sincronizando".
 * - Un conflicto saca la fila de pendientes y la pasa a conflictos: necesita a una
 *   persona (H4). El mismo conflicto no se cuenta dos veces.
 * - Un resumen de sincronizacion invalido LANZA: un contador corrupto no puede
 *   mover los numeros que bloquean el cierre. El bus aisla la excepcion (la venta
 *   sigue), pero el estado no se actualiza con basura.
 */
export function applyOfflineEvent(
  status: OfflineStatus,
  event: OfflineEvent,
  now: string = new Date().toISOString(),
): OfflineStatus {
  switch (event.type) {
    case "tray-refresh":
      // La accion ya escribio en SQLite; el hook vuelve a leer la cola local.
      return status;

    case "order-saved-local": {
      const at = canonical(now);
      const offline = true;

      if (status.items.some((item) => item.orderId === event.orderId)) {
        return { ...status, offline };
      }

      return {
        ...status,
        offline,
        items: [
          ...status.items,
          {
            orderId: event.orderId,
            total: Number.isInteger(event.total) ? event.total : 0,
            at,
            state: "pending",
          },
        ],
        counts: { ...status.counts, pending: status.counts.pending + 1 },
      };
    }

    case "needs-internet":
      return {
        ...status,
        offline: true,
        notice: { kind: "needs-internet", operation: event.operation },
      };

    case "no-session":
      return { ...status, offline: true, notice: { kind: "no-session" } };

    case "conflict": {
      const fila = status.items.find((item) => item.orderId === event.orderId);

      // Sin fila local (una venta de otra sesion) el conflicto igual cuenta: el
      // cierre tiene que verlo aunque no haya nada que mostrar (C1).
      if (fila === undefined) {
        return {
          ...status,
          offline: false,
          counts: { ...status.counts, conflicts: status.counts.conflicts + 1 },
        };
      }

      // Ya estaba contado como conflicto: el motor puede reportarlo otra vez.
      if (fila.state === "conflict") {
        return status;
      }

      return {
        ...status,
        offline: false,
        items: status.items.map((item) =>
          item.orderId === event.orderId ? { ...item, state: "conflict" } : item,
        ),
        counts: {
          pending: Math.max(0, status.counts.pending - 1),
          conflicts: status.counts.conflicts + 1,
          incidents: status.counts.incidents,
        },
      };
    }

    case "connectivity": {
      return {
        ...status,
        offline: event.offline,
        // Al volver la conexion, el aviso de "necesita internet" ya no aplica.
        notice: event.offline ? status.notice : null,
      };
    }

    case "sync-result": {
      const summary = validarResumen(event.summary);
      const pendientes = status.items.filter((item) => item.state === "pending");
      const cerradas = new Set(
        pendientes.slice(0, Math.min(summary.done, pendientes.length)).map((item) => item.orderId),
      );

      return {
        ...status,
        offline: summary.stoppedBy === "network",
        syncing: summary.stoppedBy === "max",
        // Un aviso de "necesita internet" deja de aplicar cuando el ciclo volvio a
        // hablar con el backend; si el ciclo corto por red, sigue en pantalla.
        notice: summary.stoppedBy === "network" ? status.notice : null,
        lastSyncAt: canonical(now),
        items: status.items.filter((item) => !cerradas.has(item.orderId)),
        counts: {
          pending: Math.max(0, status.counts.pending - summary.done),
          conflicts: status.counts.conflicts + summary.conflicts,
          incidents: status.counts.incidents + summary.incidents,
        },
      };
    }
  }
}

/**
 * Que dice el indicador (A3).
 *
 * Sin conexion gana sobre sincronizando: es lo que el cajero necesita saber para
 * no esperar una confirmacion que no va a llegar.
 */
export function resolveStatusView(status: OfflineStatus): OfflineStatusView {
  if (status.offline) {
    return { key: "offline", label: "Sin conexión", detail: "guardando local" };
  }

  if (status.syncing) {
    return { key: "syncing", label: "Sincronizando", detail: describePending(status.counts) };
  }

  return { key: "online", label: "En línea", detail: "todo sincronizado" };
}

export interface OfflineNoticeGuidance {
  title: string;
  body: string;
  action: string;
}

/**
 * Que se le dice al cajero cuando una operacion no se puede hacer sin red (§8).
 *
 * Nombra la operacion y dice que hacer, que es lo que pide el caso C1 en el
 * cierre y C8 en el traspaso: no alcanza con "necesita internet", porque el cajero
 * tiene que saber si puede seguir vendiendo o si tiene que llamar a alguien.
 */
export function describeNotice(notice: OfflineNotice): OfflineNoticeGuidance {
  if (notice.kind === "no-session") {
    return {
      title: "No hay turno abierto en esta terminal",
      body: "Sin turno abierto no se puede vender ni cobrar. Lo que ya se guardó local sigue en la bandeja.",
      action: "Inicia sesión con internet para abrir la caja. El turno no se pierde: queda guardado en esta terminal.",
    };
  }

  return {
    title: `${capitalizar(notice.operation)} necesita internet`,
    body: "No se hizo nada: esa operación solo se completa contra el servidor.",
    action: accionPara(notice.operation),
  };
}

function accionPara(operation: string): string {
  switch (operation) {
    case "cierre de caja":
      return "El cierre se hace cuando vuelva la conexión; mientras tanto el turno sigue guardando local.";
    case "traspaso de efectivo":
      return "Los traspasos entre cajas no se hacen sin conexión: necesitan la aprobación de otro usuario.";
    case "aprobación de cierre":
      return "Las aprobaciones son en línea: avisa al supervisor cuando vuelva la conexión.";
    case "inicio de sesión":
      return "El login necesita internet. Si ya hay un turno abierto, sigue vendiendo con la sesión del turno.";
    case "venta a crédito":
      return "El límite de crédito no se puede verificar sin conexión: cobra de contado o espera la conexión.";
    case "nota de crédito (anulación o devolución)":
      return "La anulación se resuelve con nota de crédito al reconectar; nunca se anula en local.";
    case "devolución":
      return "La devolución se encola como solicitud y se aplica cuando vuelva la conexión.";
    default:
      return "Vuelve a intentarlo cuando vuelva la conexión. La venta ya cobrada no se pierde.";
  }
}

function capitalizar(texto: string): string {
  return texto.length === 0 ? texto : `${texto[0].toUpperCase()}${texto.slice(1)}`;
}

/** "1 pendiente", "4 pendientes", "Sin pendientes". */
export function describePending(counts: OfflineStatusCounts): string {
  if (counts.pending <= 0) {
    return "Sin pendientes";
  }

  return counts.pending === 1 ? "1 pendiente" : `${counts.pending} pendientes`;
}

/**
 * Convierte el ultimo resumen del sidecar en UN evento `sync-result`.
 *
 * El loop de sync corre en el sidecar; la UI lo ve por el sondeo de estado. Se
 * guarda la marca `at` ya aplicada para no volver a descontar el mismo ciclo en
 * cada vuelta del sondeo.
 */
export function syncResultEventFrom(
  last: OfflineLastSync | null | undefined,
  seenAt: string | null,
): { event: OfflineEvent | null; seenAt: string | null } {
  if (!last || typeof last.at !== "string" || last.at === "") {
    return { event: null, seenAt };
  }

  if (last.summary === null || typeof last.summary !== "object") {
    return { event: null, seenAt };
  }

  if (last.at === seenAt) {
    return { event: null, seenAt };
  }

  return { event: { type: "sync-result", summary: last.summary }, seenAt: last.at };
}

/**
 * Reemplaza los numeros del bus con los del lector local.
 *
 * Solo toca lo que el sidecar sabe (filas y contadores): el estado de conexion y el
 * aviso salen del bus, que es quien los observa en vivo.
 */
export function mergeTraySnapshot(status: OfflineStatus, snapshot: OfflineTraySnapshot): OfflineStatus {
  return {
    ...status,
    items: [...snapshot.items],
    uncountedLots: Array.isArray(snapshot.uncountedLots) ? [...snapshot.uncountedLots] : [],
    // S26: el modo solo lectura (B7) y la intencion de venta sin resolver (B2)
    // viajan con el snapshot: es el sidecar el que los conoce.
    readOnly: snapshot.readOnly ?? null,
    saleIntent: snapshot.saleIntent ?? null,
    closePending: snapshot.closePending ?? null,
    closeApprovalPending: snapshot.closeApprovalPending ?? null,
    leaseTrust: snapshot.leaseTrust ?? status.leaseTrust ?? null,
    appVersionBlock: snapshot.appVersionBlock ?? status.appVersionBlock ?? null,
    counts: {
      pending: assertContador(snapshot.counts.pending, "pending"),
      conflicts: assertContador(snapshot.counts.conflicts, "conflicts"),
      incidents: assertContador(snapshot.counts.incidents, "incidents"),
      ...(snapshot.counts.sanitaryIncidents !== undefined
        ? {
            sanitaryIncidents: assertContador(
              snapshot.counts.sanitaryIncidents,
              "sanitaryIncidents",
            ),
          }
        : {}),
      ...(snapshot.counts.zPending !== undefined
        ? { zPending: assertContador(snapshot.counts.zPending, "zPending") }
        : {}),
      ...(snapshot.counts.uncountedNegatives !== undefined
        ? {
            uncountedNegatives: assertContador(
              snapshot.counts.uncountedNegatives,
              "uncountedNegatives",
            ),
          }
        : {}),
      ...(snapshot.counts.catalogChanges !== undefined
        ? { catalogChanges: assertContador(snapshot.counts.catalogChanges, "catalogChanges") }
        : {}),
    },
  };
}

const STOPPED_BY: ReadonlyArray<string> = ["empty", "max", "network", "conflict", "not-due"];

function validarResumen(summary: SyncCycleSummary): {
  done: number;
  incidents: number;
  conflicts: number;
  stoppedBy: string;
} {
  if (summary === null || typeof summary !== "object") {
    throw new Error("el resumen de sincronizacion no es un objeto");
  }

  if (!STOPPED_BY.includes(summary.stoppedBy)) {
    throw new Error(`motivo de corte desconocido en el resumen: ${JSON.stringify(summary.stoppedBy)}`);
  }

  return {
    done: assertContador(summary.done, "done"),
    incidents: assertContador(summary.incidents, "incidents"),
    conflicts: assertContador(summary.conflicts, "conflicts"),
    stoppedBy: summary.stoppedBy,
  };
}

function assertContador(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} tiene que ser un entero no negativo, llego ${value}`);
  }

  return value;
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el estado offline: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
