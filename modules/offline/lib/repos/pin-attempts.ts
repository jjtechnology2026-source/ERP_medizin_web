// Auditoría de intentos de PIN y estado de bloqueo (S18 / caso H5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Cada intento queda en `pin_attempt` con el agente, la hora, el resultado y el
// estado de bloqueo (racha fallida y `locked_until`). El bloqueo de 5 minutos
// vive en SQLite, así que sobrevive a reiniciar la aplicación.

import type { SqlDriver } from "../db/driver.ts";

export type PinAttemptResult = "ok" | "invalid" | "locked" | "no_verifier" | "required";

export interface PinAttemptInput {
  agentId: string;
  at: string;
  result: PinAttemptResult;
  failedStreak: number;
  lockedUntil: string | null;
  /** Uptime monotono (ms) al momento de bloquear; inmune al reloj de pared. */
  lockedUptimeMs?: number | null;
}

export interface PinAttemptRecord {
  id: number;
  agentId: string;
  at: string;
  result: PinAttemptResult;
  failedStreak: number;
  lockedUntil: string | null;
  lockedUptimeMs: number | null;
}

const SELECT_COLUMNS = `
  id,
  agent_id AS agentId,
  at,
  result,
  failed_streak AS failedStreak,
  locked_until AS lockedUntil,
  locked_uptime_ms AS lockedUptimeMs
`;

/** Registra un intento. Nunca se borra: la auditoría queda consultable. */
export function recordPinAttempt(driver: SqlDriver, input: PinAttemptInput): void {
  driver.run(
    `INSERT INTO pin_attempt (agent_id, at, result, failed_streak, locked_until, locked_uptime_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.agentId,
      input.at,
      input.result,
      input.failedStreak,
      input.lockedUntil,
      input.lockedUptimeMs ?? null,
    ],
  );
}

/** Todos los intentos, del más viejo al más nuevo; opcionalmente de un agente. */
export function listPinAttempts(driver: SqlDriver, agentId?: string): PinAttemptRecord[] {
  const filas =
    agentId === undefined
      ? driver.all<PinAttemptRecord>(
          `SELECT ${SELECT_COLUMNS} FROM pin_attempt ORDER BY id ASC`,
        )
      : driver.all<PinAttemptRecord>(
          `SELECT ${SELECT_COLUMNS} FROM pin_attempt WHERE agent_id = ? ORDER BY id ASC`,
          [agentId],
        );

  return filas.map((fila) => ({ ...fila }));
}

/** Último intento del agente: de ahí sale la racha y el bloqueo vigente. */
export function latestPinAttempt(driver: SqlDriver, agentId: string): PinAttemptRecord | null {
  const fila = driver.get<PinAttemptRecord>(
    `SELECT ${SELECT_COLUMNS} FROM pin_attempt WHERE agent_id = ? ORDER BY id DESC LIMIT 1`,
    [agentId],
  );

  return fila === undefined ? null : { ...fila };
}
