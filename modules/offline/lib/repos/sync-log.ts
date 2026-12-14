// Bitacora de sincronizacion (S2, S7 / caso B9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Cada intento de push/confirm deja una fila: que se mando, como salio y que
// error hubo. Es lo que el cajero y el soporte miran cuando "no sincroniza", y
// sobrevive a cerrar y abrir la app porque vive en la base local.
//
// La bitacora es diagnostico, no la cola: la cola es `outbox`. Por eso guarda un
// extracto del payload (`payload_excerpt`) y no el cuerpo entero de la venta.

import type { SqlDriver } from "../db/driver.ts";

export interface SyncLogEntry {
  /** `push`, `confirm`, `reapertura`, ... */
  phase: string;
  kind: string;
  /** `ok`, `error`, `skipped`, ... */
  outcome: string;
  payloadExcerpt?: string | null;
  error?: string | null;
  at?: string;
  id?: string;
}

export interface SyncLogRecord {
  id: string;
  at: string;
  phase: string;
  kind: string;
  payloadExcerpt: string | null;
  outcome: string;
  error: string | null;
}

const SELECT_COLUMNS = `
  id,
  at,
  phase,
  kind,
  payload_excerpt AS payloadExcerpt,
  outcome,
  error
`;

/** Guarda una entrada de la bitacora. Devuelve el id con el que quedo. */
export function logSync(driver: SqlDriver, entry: SyncLogEntry): string {
  const at = entry.at ?? new Date().toISOString();
  const id = entry.id ?? `${at}#${nuevoId()}`;

  driver.run(
    "INSERT INTO sync_log (id, at, phase, kind, payload_excerpt, outcome, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      at,
      entry.phase,
      entry.kind,
      entry.payloadExcerpt ?? null,
      entry.outcome,
      entry.error ?? null,
    ],
  );

  return id;
}

/**
 * Ultimas `limit` entradas, de la mas reciente a la mas vieja. `limit` se acota a
 * un entero no negativo: 0 devuelve vacio, en lugar de "todas".
 */
export function listRecentSyncLog(driver: SqlDriver, limit = 50): SyncLogRecord[] {
  const rows = Math.max(0, Math.trunc(Number.isFinite(limit) ? limit : 0));

  return driver.all<SyncLogRecord>(
    `SELECT ${SELECT_COLUMNS} FROM sync_log ORDER BY at DESC, id DESC LIMIT ?`,
    [rows],
  );
}

function nuevoId(): string {
  return globalThis.crypto.randomUUID();
}
