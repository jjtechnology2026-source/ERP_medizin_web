// Filas de la bandeja de pendientes del turno (S2, S11 / casos C1, E2, H4 de
// `odd/tasks/pos-offline-desktop.md` y §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// El componente solo pinta: el monto, la hora, el estado y las tres salidas legales
// salen de aca, asi la bandeja se prueba sin navegador.
//
// DINERO: `total` viene en unidades menores (centimos) como toda la base local; un
// centimo inventado descuadra el arqueo, por eso `formatAmount` no acepta
// fracciones ni `NaN`.

import type {
  OfflineTrayItem,
  OfflineTrayItemState,
  OfflineTrayLine,
} from "./offline-status.ts";

export interface PendingRow {
  orderId: string;
  /** Monto ya formateado para mostrar. */
  amount: string;
  /** Hora local corta (`14:05`), o `-` si la fecha no se puede leer. */
  time: string;
  state: OfflineTrayItemState;
  stateLabel: string;
  /** Estado real de la venta local: la matriz de salidas depende de el. */
  orderStatus: string;
  fiscalNumeroControl: string | null;
  fiscalSerie: string | null;
  /** La devolucion ya se encolo con su nota de credito (D5): ninguna salida aplica. */
  refundRequested: boolean;
  /** Lineas locales de la venta, para elegir que sustituir. */
  lines: OfflineTrayLine[];
}

const STATE_LABELS: Record<OfflineTrayItemState, string> = {
  pending: "Pendiente",
  conflict: "Conflicto",
  refunded: "Anulada",
};

/**
 * Monto en unidades mayores.
 *
 * Se arma a mano en vez de con `toLocaleString` para que el resultado no dependa
 * del locale del WebView: el mismo turno tiene que mostrar los mismos numeros en
 * todas las cajas.
 */
export function formatAmount(totalMinor: number, currency = "USD"): string {
  if (!Number.isInteger(totalMinor)) {
    throw new Error(`el total tiene que ser un entero en unidades menores, llego ${totalMinor}`);
  }

  const signo = totalMinor < 0 ? "-" : "";
  const absoluto = Math.abs(totalMinor);
  const enteros = Math.floor(absoluto / 100);
  const centimos = String(absoluto % 100).padStart(2, "0");
  const monto = `${enteros}.${centimos}`;

  return currency === "USD" ? `${signo}$${monto}` : `${signo}${monto} ${currency}`;
}

/** Hora local `HH:MM` en 24 horas; una fecha ilegible queda `-`, no rompe la fila. */
export function formatLocalTime(iso: string): string {
  const parsed = Date.parse(String(iso ?? ""));

  if (Number.isNaN(parsed)) {
    return "-";
  }

  const fecha = new Date(parsed);

  return `${String(fecha.getHours()).padStart(2, "0")}:${String(fecha.getMinutes()).padStart(2, "0")}`;
}

/**
 * Filas para la bandeja, en el mismo orden de la cola (FIFO, §7.1): lo primero que
 * se guardo es lo primero que hay que resolver y lo que bloquea el cierre.
 *
 * Un estado desconocido (una fila vieja de otra version) se muestra como pendiente:
 * esconderla seria peor que mostrarla.
 */
export function toPendingRows(items: readonly OfflineTrayItem[]): PendingRow[] {
  const filas = Array.isArray(items) ? items : [];

  return filas.map((item) => {
    const state: OfflineTrayItemState =
      item?.state === "conflict" ? "conflict" : item?.state === "refunded" ? "refunded" : "pending";

    return {
      orderId: String(item?.orderId ?? ""),
      amount: formatAmount(Number.isInteger(item?.total) ? item.total : 0),
      time: formatLocalTime(item?.at ?? ""),
      state,
      stateLabel: STATE_LABELS[state],
      orderStatus: typeof item?.status === "string" ? item.status : state,
      fiscalNumeroControl:
        typeof item?.fiscalNumeroControl === "string" ? item.fiscalNumeroControl : null,
      fiscalSerie: typeof item?.fiscalSerie === "string" ? item.fiscalSerie : null,
      refundRequested:
        (item as (OfflineTrayItem & { refundRequested?: unknown }) | null)?.refundRequested === true,
      lines: Array.isArray(item?.lines) ? item.lines : [],
    };
  });
}

/** Salidas legales de una venta en conflicto (§6.3). */
export type LegalExitId = "completar" | "sustituir" | "anular-devolucion";

export interface LegalExit {
  id: LegalExitId;
  label: string;
}

/**
 * Las tres salidas de §6.3 con su etiqueta.
 *
 * La disponibilidad de cada una (habilitada o con su motivo) sale de
 * `exitAvailability` en `tray-exits.ts`: depende del estado de la venta, de si
 * tiene comprobante fiscal y de si hay red.
 */
export const LEGAL_EXITS: readonly LegalExit[] = [
  { id: "completar", label: "Completar" },
  { id: "sustituir", label: "Sustituir producto" },
  { id: "anular-devolucion", label: "Anular con devolución" },
];

/**
 * Permisos que abren la bandeja (H4/S27: un agente sin permiso no la abre; solo
 * un supervisor resuelve conflictos).
 *
 * La lista es acotada a proposito:
 * - `accounting.cash`: el permiso de caja que nombra la especificacion.
 * - `supervisor`: el rol explicito con el que este repo y el backend nombran a
 *   quien aprueba y audita la operacion de caja.
 *
 * Quedan afuera los permisos administrativos y contables (`admin`,
 * `administrativo`, `contable`): no son de quien resuelve un conflicto de caja.
 * Las salidas siguen exigiendo el PIN del agente que llama (S18/H4, sin cambios).
 */
const TRAY_PERMITS: readonly string[] = ["accounting.cash", "supervisor"];

export function canOpenTray(permits: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(permits)) {
    return false;
  }

  return permits.some(
    (permit) => typeof permit === "string" && TRAY_PERMITS.includes(permit.trim().toLowerCase()),
  );
}

/**
 * Permisos del agente autenticado tal como llegan en el token de next-auth
 * (`token.user.permits`), en la misma forma que espera `canOpenTray`.
 *
 * Cualquier otra forma (sin agente, sin arreglo, entradas que no son texto) da una
 * lista vacia: un token raro no concede permisos, los quita.
 */
export function permitsFromSession(usuario: unknown): string[] {
  if (typeof usuario !== "object" || usuario === null) {
    return [];
  }

  const crudos = (usuario as { permits?: unknown }).permits;

  if (!Array.isArray(crudos)) {
    return [];
  }

  return crudos.filter((permit): permit is string => typeof permit === "string");
}
