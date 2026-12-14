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

import type { OfflineTrayItem, OfflineTrayItemState } from "./offline-status.ts";

export interface PendingRow {
  orderId: string;
  /** Monto ya formateado para mostrar. */
  amount: string;
  /** Hora local corta (`14:05`), o `-` si la fecha no se puede leer. */
  time: string;
  state: OfflineTrayItemState;
  stateLabel: string;
}

const STATE_LABELS: Record<OfflineTrayItemState, string> = {
  pending: "Pendiente",
  conflict: "Conflicto",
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
    const state: OfflineTrayItemState = item?.state === "conflict" ? "conflict" : "pending";

    return {
      orderId: String(item?.orderId ?? ""),
      amount: formatAmount(Number.isInteger(item?.total) ? item.total : 0),
      time: formatLocalTime(item?.at ?? ""),
      state,
      stateLabel: STATE_LABELS[state],
    };
  });
}

/** Salidas legales de una venta en conflicto (§6.3). */
export type LegalExitId = "completar" | "sustituir" | "anular-devolucion";

export interface LegalExit {
  id: LegalExitId;
  label: string;
  /** T9 es quien las ejecuta: mientras no exista, se muestran y no se pueden usar. */
  enabled: false;
  disabledReason: string;
}

/**
 * Las tres salidas de §6.3, deshabilitadas con su motivo.
 *
 * No se habilitan desde la UI: la resolucion del conflicto es del backend (T9), y
 * un boton que no hace nada es peor que uno apagado que explica por que.
 */
export const LEGAL_EXITS: readonly LegalExit[] = [
  {
    id: "completar",
    label: "Completar",
    enabled: false,
    disabledReason: "Completar la venta se resuelve en el backend: todavía no está disponible sin internet.",
  },
  {
    id: "sustituir",
    label: "Sustituir producto",
    enabled: false,
    disabledReason: "Sustituir exige reenviar la venta con otro producto: todavía no está disponible sin internet.",
  },
  {
    id: "anular-devolucion",
    label: "Anular con devolución",
    enabled: false,
    disabledReason:
      "Anular es nota de crédito y la devolución se encola como solicitud: todavía no está disponible sin internet.",
  },
];

/**
 * Permisos que abren la bandeja (H4: un agente sin permiso no la abre; solo un
 * supervisor resuelve conflictos).
 *
 * `accounting.cash` es el permiso que nombra la especificacion. Mientras el lease
 * offline no emita su whitelist (T13), tambien mandan los permisos de administracion
 * que ya existen en este repo: si no, hoy nadie podria abrir la bandeja.
 *
 * TODO(T13): dejar solo `accounting.cash` cuando el lease emita los permisos
 * offline, sin tocar los componentes.
 */
const TRAY_PERMITS: readonly string[] = ["accounting.cash", "admin", "administrativo", "contable"];

export function canOpenTray(permits: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(permits)) {
    return false;
  }

  return permits.some(
    (permit) => typeof permit === "string" && TRAY_PERMITS.includes(permit.trim().toLowerCase()),
  );
}
