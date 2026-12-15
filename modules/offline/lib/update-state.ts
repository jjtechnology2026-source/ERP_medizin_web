// Estado de la actualizacion del ejecutable (S28 / casos F1 y F5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// DOS REGLAS QUE NO SE PUEDEN PERDER:
// 1. F1 — el ejecutable NO se actualiza con el turno abierto ni con pendientes en
//    la cola. Cuando hay una actualizacion disponible pero la terminal no puede
//    instalarla, el estado es `deferred` con el motivo EXPLICITO para el cajero.
// 2. F5 — "sin conexión" es un estado propio. Si el bucket o el servidor de
//    updates no responden, la caja sigue operando y el estado mostrado es
//    `offline_or_unreachable`, NUNCA `up_to_date`.
//
// El modulo es PURO: recibe los hechos (sonda del updater y estado local del
// turno) y devuelve el veredicto. La sonda la hace el shell de Tauri y el estado
// local lo lee el sidecar; aca no se toca la red ni SQLite.

export const UPDATE_AVAILABLE = "update_available";
export const UP_TO_DATE = "up_to_date";
export const OFFLINE_OR_UNREACHABLE = "offline_or_unreachable";
export const DEFERRED = "deferred";

export const UPDATE_STATES = [
  UPDATE_AVAILABLE,
  UP_TO_DATE,
  OFFLINE_OR_UNREACHABLE,
  DEFERRED,
] as const;

export type UpdateState = (typeof UPDATE_STATES)[number];

/** Motivos explicitos por los que la instalacion se difiere. */
export const TURN_OPEN = "TURN_OPEN";
export const OUTBOX_PENDING = "OUTBOX_PENDING";
export const LOCAL_STATUS_UNKNOWN = "LOCAL_STATUS_UNKNOWN";

export const UPDATE_DEFER_CODES = [TURN_OPEN, OUTBOX_PENDING, LOCAL_STATUS_UNKNOWN] as const;

export type UpdateDeferCode = (typeof UPDATE_DEFER_CODES)[number];

/** Los cuatro contadores de la cola local que bloquean la instalacion (F1). */
export interface UpdateGateCounts {
  pending: number;
  conflicts: number;
  zPending: number;
  uncountedNegatives: number;
}

export interface UpdateGateInput {
  /** Hay un turno de caja abierto (lease en estado `open`). */
  turnOpen: boolean;
  counts: UpdateGateCounts;
}

export interface UpdateStateView {
  key: UpdateState;
  /** Etiqueta corta para el indicador del navbar. */
  label: string;
  /** Tono visual; `amber` es "sin conexión" / diferido, nunca verde. */
  tone: "sky" | "emerald" | "amber";
}

/**
 * Traduce el estado a la etiqueta visible (F5). `offline_or_unreachable` dice
 * "sin conexión" y tiene tono distinto de `up_to_date` ("al día"): el cajero
 * nunca puede confundir un bucket caido con estar actualizado.
 */
export function describeUpdateState(state: UpdateState): UpdateStateView {
  switch (state) {
    case UPDATE_AVAILABLE:
      return { key: UPDATE_AVAILABLE, label: "Actualización disponible", tone: "sky" };
    case UP_TO_DATE:
      return { key: UP_TO_DATE, label: "Al día", tone: "emerald" };
    case DEFERRED:
      return { key: DEFERRED, label: "Actualización diferida", tone: "amber" };
    case OFFLINE_OR_UNREACHABLE:
    default:
      return { key: OFFLINE_OR_UNREACHABLE, label: "Sin conexión", tone: "amber" };
  }
}

export interface UpdateDeferReason {
  code: UpdateDeferCode;
  /** Texto para el cajero: dice que falta para poder actualizar. */
  message: string;
  counts?: UpdateGateCounts;
}

export interface UpdateGateResult {
  allowed: boolean;
  reasons: UpdateDeferReason[];
}

/** Sonda del updater nativo tal como la devuelve el shell. */
export type UpdateCheckProbe =
  | { status: "available"; version: string; currentVersion?: string }
  | { status: "up_to_date"; currentVersion?: string }
  | { status: "unreachable"; detail?: string };

export interface UpdateOutcome {
  state: UpdateState;
  /** `true` solo en `update_available`: la instalacion puede proceder. */
  canInstall: boolean;
  currentVersion: string | null;
  availableVersion: string | null;
  /** Motivos de la postergacion; vacio salvo en `deferred`. */
  reasons: UpdateDeferReason[];
  /** Mensaje en espanol para la UI. */
  message: string;
}

function assertContador(valor: unknown, nombre: string): number {
  if (typeof valor !== "number" || !Number.isInteger(valor) || valor < 0) {
    throw new Error(
      `contador de cola invalido (${nombre}): ${JSON.stringify(valor)}. Un contador corrupto no habilita una actualizacion.`,
    );
  }

  return valor;
}

function normalizarCuenta(counts: Partial<UpdateGateCounts> | undefined): UpdateGateCounts {
  return {
    pending: assertContador(counts?.pending ?? 0, "pending"),
    conflicts: assertContador(counts?.conflicts ?? 0, "conflicts"),
    zPending: assertContador(counts?.zPending ?? 0, "zPending"),
    uncountedNegatives: assertContador(counts?.uncountedNegatives ?? 0, "uncountedNegatives"),
  };
}

function razonTurnoAbierto(): UpdateDeferReason {
  return {
    code: TURN_OPEN,
    message: "hay un turno de caja abierto; la actualización se instala cuando se cierre el turno",
  };
}

function razonOutbox(counts: UpdateGateCounts): UpdateDeferReason {
  const total = counts.pending + counts.conflicts + counts.zPending + counts.uncountedNegatives;

  return {
    code: OUTBOX_PENDING,
    message:
      `quedan ${total} operaciones sin sincronizar (pendientes ${counts.pending}, ` +
      `conflictos ${counts.conflicts}, Z sin registrar ${counts.zPending}, ` +
      `lotes negativos sin contar ${counts.uncountedNegatives}); ` +
      "la actualización se instala cuando la cola quede vacía",
    counts,
  };
}

function razonEstadoDesconocido(detalle?: string): UpdateDeferReason {
  const sufijo = detalle === undefined || detalle.trim() === "" ? "" : ` (${detalle.trim()})`;

  return {
    code: LOCAL_STATUS_UNKNOWN,
    message:
      "no se pudo leer el estado local del turno y la cola; la actualización se difiere " +
      `hasta poder verificarlo${sufijo}`,
  };
}

/**
 * Veredicto del portero de actualizacion (F1): solo con el turno cerrado y la
 * cola vacia se puede instalar. Un contador corrupto lanza: no habilita nada.
 */
export function updateGate(input: UpdateGateInput): UpdateGateResult {
  const counts = normalizarCuenta(input.counts);
  const reasons: UpdateDeferReason[] = [];

  if (input.turnOpen === true) {
    reasons.push(razonTurnoAbierto());
  }

  const total = counts.pending + counts.conflicts + counts.zPending + counts.uncountedNegatives;

  if (total > 0) {
    reasons.push(razonOutbox(counts));
  }

  return { allowed: reasons.length === 0, reasons };
}

/**
 * Punto de fallo cerrado del portero: no se pudo leer el estado local (sidecar
 * caido, base danada). Se difiere con motivo explicito en vez de asumir que la
 * terminal esta libre.
 */
export function unknownUpdateGate(detail?: string): UpdateGateResult {
  return { allowed: false, reasons: [razonEstadoDesconocido(detail)] };
}

function sinConexion(detail?: string): UpdateOutcome {
  const sufijo = detail === undefined || detail.trim() === "" ? "" : ` (${detail.trim()})`;

  return {
    state: OFFLINE_OR_UNREACHABLE,
    canInstall: false,
    currentVersion: null,
    availableVersion: null,
    reasons: [],
    message:
      "Sin conexión: no se pudo consultar la actualización. La caja sigue operando normal; " +
      `se reintenta cuando vuelva la conexión${sufijo}`,
  };
}

/**
 * Traduce la sonda del updater y el estado local al estado visible (F1, F5).
 *
 * Cualquier sonda que no sea `available` o `up_to_date` cae en
 * `offline_or_unreachable`: un estado raro nunca se muestra como "al día".
 */
export function resolveUpdateOutcome(input: {
  probe: UpdateCheckProbe | null | undefined;
  gate?: UpdateGateResult | null;
  currentVersion?: string | null;
}): UpdateOutcome {
  const probe = input.probe;
  const status = typeof probe?.status === "string" ? probe.status : "";

  if (status === "up_to_date") {
    const current = "currentVersion" in (probe as object)
      ? (probe as { currentVersion?: string }).currentVersion ?? null
      : input.currentVersion ?? null;

    return {
      state: UP_TO_DATE,
      canInstall: false,
      currentVersion: current,
      availableVersion: null,
      reasons: [],
      message: "La aplicación está al día.",
    };
  }

  if (status !== "available") {
    const outcome = sinConexion(
      probe !== null && probe !== undefined && typeof (probe as { detail?: unknown }).detail === "string"
        ? (probe as { detail: string }).detail
        : undefined,
    );

    return { ...outcome, currentVersion: input.currentVersion ?? null };
  }

  const disponible = probe as { version?: unknown; currentVersion?: unknown };
  const version = typeof disponible.version === "string" ? disponible.version.trim() : "";
  const current =
    typeof disponible.currentVersion === "string" && disponible.currentVersion.trim() !== ""
      ? disponible.currentVersion.trim()
      : input.currentVersion ?? null;
  const gate = input.gate ?? null;

  if (gate === null || gate.allowed !== true) {
    const reasons =
      gate !== null && Array.isArray(gate.reasons) && gate.reasons.length > 0
        ? [...gate.reasons]
        : [razonEstadoDesconocido()];

    return {
      state: DEFERRED,
      canInstall: false,
      currentVersion: current,
      availableVersion: version === "" ? null : version,
      reasons,
      message:
        `Hay una actualización disponible${version === "" ? "" : ` (${version})`}, pero se difiere: ` +
        reasons.map((razon) => razon.message).join("; "),
    };
  }

  return {
    state: UPDATE_AVAILABLE,
    canInstall: true,
    currentVersion: current,
    availableVersion: version === "" ? null : version,
    reasons: [],
    message:
      `Hay una actualización disponible${version === "" ? "" : ` (${version})`}: la terminal no ` +
      "tiene turno abierto ni pendientes, se puede instalar ahora.",
  };
}
