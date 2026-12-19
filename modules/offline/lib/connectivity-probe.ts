// Sonda de conectividad con histeresis (S21 / casos A7, D11 de
// `odd/tasks/pos-offline-desktop.md`).
//
// POR QUE HISTERESIS: una red que sube y baja cada minuto no puede hacer oscilar
// el indicador en cada request. Hacen falta N fallos CONSECUTIVOS para pasar a
// offline y M exitos CONSECUTIVOS para volver a online. Un exito aislado en
// medio de una caida no alcanza, y un fallo aislado en medio de una racha buena
// tampoco.

/** N: fallos consecutivos que declarar la terminal sin conexion (A7). */
export const PROBE_FAILURES_TO_OFFLINE = 2;

/** M: exitos consecutivos que devolver la terminal a online (A7). */
export const PROBE_SUCCESSES_TO_ONLINE = 2;

export interface ProbeState {
  online: boolean;
  failures: number;
  successes: number;
}

export function initialProbeState(): ProbeState {
  return { online: true, failures: 0, successes: 0 };
}

/** Aplica el resultado de una sonda y devuelve el estado nuevo (puro). */
export function recordProbeOutcome(state: ProbeState, reachable: boolean): ProbeState {
  if (reachable) {
    if (state.online) {
      return { online: true, failures: 0, successes: 0 };
    }

    const successes = state.successes + 1;

    if (successes >= PROBE_SUCCESSES_TO_ONLINE) {
      return { online: true, failures: 0, successes: 0 };
    }

    return { online: false, failures: 0, successes };
  }

  if (!state.online) {
    return { online: false, failures: 0, successes: 0 };
  }

  const failures = state.failures + 1;

  if (failures >= PROBE_FAILURES_TO_OFFLINE) {
    return { online: false, failures: 0, successes: 0 };
  }

  return { online: true, failures, successes: 0 };
}
