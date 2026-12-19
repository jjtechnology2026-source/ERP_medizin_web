// Bloqueos del cierre de caja offline (S4 / casos C1, C9, H4 de
// `odd/tasks/pos-offline-desktop.md` y §11 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// Este modulo es PURO: recibe los numeros del turno y devuelve el veredicto. Asi
// la pantalla de cierre no reimplementa la regla y la regla que protege el arqueo
// se prueba sin navegador ni base.
//
// EL ORDEN DE LAS RAZONES ES EL DE §11 y no es cosmetico: el cajero lee primero lo
// que puede resolver solo (subir la cola), despues lo que exige contar un lote, y
// al final lo que necesita a otra persona (conflictos) y la red (S4). `offline` va
// ultimo porque es absoluto: cerrar SIEMPRE necesita internet.
//
// Que un lote quede en negativo NO bloquea por si mismo (§6.3): lo que bloquea es
// que nadie haya contado ese lote. Y los conflictos se cuentan aparte de los
// pendientes aunque sean filas de la misma cola: son el unico caso que no se
// resuelve reintentando (H4).

export type CloseBlockReason =
  | "pending"
  | "uncounted-negatives"
  | "z-pending"
  | "conflicts"
  | "offline";

/**
 * C2: codigo y mensaje del turno pendiente de cierre (el cierre se inicio y su
 * envio no confirmo). Viven en este modulo puro para que la UI de cierre y el
 * sidecar muestren EXACTAMENTE el mismo texto.
 */
export const CIERRE_PENDIENTE_CODE = "CIERRE_PENDIENTE";

export const CIERRE_PENDIENTE_MESSAGE =
  "Turno pendiente de cierre: no se puede vender más, solo sincroniza y reintenta el cierre.";

export interface CloseGuardInput {
  /** Operaciones del turno sin sincronizar (outbox, §7.1). */
  pending: number;
  /** Conflictos sin resolver: necesitan a una persona (H4). */
  conflicts: number;
  /** Lotes con stock negativo auditado sin conteo fisico (§6.3, S11). */
  uncountedNegatives: number;
  /** Z impreso y no registrado en el sistema (C9). */
  zPending: number;
  /** La terminal esta sin red: cerrar exige internet (S4). */
  offline: boolean;
}

export interface CloseGuardResult {
  canClose: boolean;
  /** Razones en el orden de §11, con `offline` al final. */
  reasons: CloseBlockReason[];
}

/**
 * Veredicto del cierre.
 *
 * Orden: pendientes, lotes negativos sin conteo, Z pendiente, conflictos, sin red.
 * Un contador corrupto lanza: un numero negativo o fraccionario no puede habilitar
 * el cierre de un turno con plata adentro.
 */
export function closeGuard(input: CloseGuardInput): CloseGuardResult {
  const pending = assertContador(input.pending, "pending");
  const conflicts = assertContador(input.conflicts, "conflicts");
  const uncountedNegatives = assertContador(input.uncountedNegatives, "uncountedNegatives");
  const zPending = assertContador(input.zPending, "zPending");

  const reasons: CloseBlockReason[] = [];

  if (pending > 0) {
    reasons.push("pending");
  }

  if (uncountedNegatives > 0) {
    reasons.push("uncounted-negatives");
  }

  if (zPending > 0) {
    reasons.push("z-pending");
  }

  if (conflicts > 0) {
    reasons.push("conflicts");
  }

  // S4: ultimo en la lista y primero en jerarquia: sin red el cierre no existe,
  // aunque el turno este impecable.
  if (input.offline === true) {
    reasons.push("offline");
  }

  return { canClose: reasons.length === 0, reasons };
}

/** Resumen del turno que maneja la pantalla de cierre. */
export interface CloseSummary {
  /** Operaciones del turno sin sincronizar (incluye los conflictos, §11). */
  pending: number;
  /** Z impreso y no registrado (C9). */
  zPending: number;
  /** Sin red no se cierra (S4). */
  offline: boolean;
}

/**
 * La firma que usan las pantallas de caja: `canClose(summary, openConflicts,
 * uncountedNegatives)`.
 *
 * Delega en `closeGuard` para que no existan dos verdades sobre el cierre.
 */
export function canClose(
  summary: CloseSummary,
  openConflicts: number,
  uncountedNegatives: number,
): CloseGuardResult {
  return closeGuard({
    pending: summary.pending,
    conflicts: openConflicts,
    uncountedNegatives,
    zPending: summary.zPending,
    offline: summary.offline,
  });
}

/**
 * Texto de cada razon para el cajero. Sin jerga: el que cierra la caja no sabe que
 * es un outbox, y "pendiente de sincronizar" es lo que ya vio en el indicador.
 */
/**
 * Texto de rechazo del cierre para la accion de la pantalla: `null` si el turno
 * se puede cerrar; si no, las razones exactas en el orden de §11. La pantalla de
 * cierre deshabilita el boton y usa este mismo texto al intentar cerrar.
 */
export function closeRefusalMessage(verdict: CloseGuardResult): string | null {
  if (verdict.canClose) {
    return null;
  }

  return verdict.reasons.map((razon) => CLOSE_REASON_LABELS[razon]).join(" ");
}

export const CLOSE_REASON_LABELS: Record<CloseBlockReason, string> = {
  pending: "Hay operaciones del turno sin sincronizar: se suben antes de cerrar.",
  "uncounted-negatives": "Hay lotes con stock negativo sin conteo físico: se cuentan antes de cerrar.",
  "z-pending": "El Z se imprimió pero todavía no se registró en el sistema: se sube antes de cerrar.",
  conflicts: "Hay ventas en conflicto: las tiene que resolver un supervisor.",
  offline: "Cerrar la caja necesita internet: vuelve a intentarlo cuando vuelva la conexión.",
};

function assertContador(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} tiene que ser un entero no negativo, llego ${value}`);
  }

  return value;
}
