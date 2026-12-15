// Portero de actualizacion del lado del sidecar (S28 / caso F1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El shell de Tauri no puede leer SQLite (el unico escritor es el sidecar): pide
// este veredicto por loopback antes de instalar una actualizacion. Se miran las
// DOS condiciones de F1: turno abierto (lease en estado `open`) y cola con
// pendientes (`pending`, `conflicts`, `zPending`, `uncountedNegatives`).
//
// Ante cualquier duda (base danada, lectura fallida) se DIFIERE con motivo
// explicito: es preferible postergar una actualizacion a cortar una caja a mitad
// de turno.

import type { SqlDriver } from "../lib/db/driver.ts";
import {
  unknownUpdateGate,
  updateGate,
  type UpdateGateCounts,
  type UpdateGateResult,
} from "../lib/update-state.ts";
import { readTraySnapshot } from "./status.ts";

export interface UpdateGateSnapshot extends UpdateGateResult {
  turnOpen: boolean;
  counts: UpdateGateCounts;
  readError?: string;
}

const CERO: UpdateGateCounts = {
  pending: 0,
  conflicts: 0,
  zPending: 0,
  uncountedNegatives: 0,
};

function contarTurnosAbiertos(driver: SqlDriver): number {
  const fila = driver.get<{ total: number | bigint | null }>(
    "SELECT COUNT(*) AS total FROM session_lease WHERE status = 'open'",
  );
  const total = fila?.total;

  if (typeof total === "bigint") return Number(total);
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

/**
 * Lee el estado real de la terminal y devuelve si se puede actualizar.
 *
 * `readUpdateGate` siempre devuelve un veredicto (nunca lanza): un rechazo por
 * lectura ilegible viene con codigo `LOCAL_STATUS_UNKNOWN`.
 */
export function readUpdateGate(driver: SqlDriver): UpdateGateSnapshot {
  try {
    const snapshot = readTraySnapshot(driver);

    if (typeof snapshot.readError === "string" && snapshot.readError !== "") {
      return {
        ...unknownUpdateGate(snapshot.readError),
        turnOpen: false,
        counts: { ...CERO },
        readError: snapshot.readError,
      };
    }

    const turnOpen = contarTurnosAbiertos(driver) > 0;
    const counts: UpdateGateCounts = {
      pending: snapshot.counts.pending,
      conflicts: snapshot.counts.conflicts,
      zPending: snapshot.counts.zPending ?? 0,
      uncountedNegatives: snapshot.counts.uncountedNegatives ?? 0,
    };

    return { ...updateGate({ turnOpen, counts }), turnOpen, counts };
  } catch (error) {
    const detalle = error instanceof Error ? error.message : String(error);

    return {
      ...unknownUpdateGate(detalle),
      turnOpen: false,
      counts: { ...CERO },
      readError: detalle,
    };
  }
}
