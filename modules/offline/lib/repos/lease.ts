// Lease del turno offline (S3, S4, S7 / casos A3, A4, H1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El lease es la licencia para vender sin internet: la emite el backend al abrir
// caja y el POS la guarda firmada. Vive en `session_lease`, una fila por turno.
//
// ANTI-MANIPULACION DEL RELOJ (H1): la fecha que manda no es la del sistema
// operativo. `server_time_seen` guarda la ultima hora que confirmo el servidor y
// solo avanza (`recordServerTimeSeen`). `isLeaseUsable` compara contra
// `max(ahora_local, server_time_seen)`, asi que atrasar el reloj no devuelve
// horas de licencia y adelantarlo no hace falta: adelantarlo ya vence el lease.
//
// Lo que falta para cerrar H1 del todo: el contador monotomico persistido que
// pide §9. Necesita una columna en `session_lease`, o sea una migracion nueva de
// T3, y esta tarea no edita el esquema. Queda anotado como deuda para T13.

import type { SqlDriver } from "../db/driver.ts";

const MS_PER_HOUR = 3_600_000;

export interface OfflineLease {
  sesionCajaId: string;
  cajaId: string;
  agentId: string;
  pharmacyId: string;
  serieFiscal: string | null;
  openedAt: string;
  expiresAt: string;
  maxOfflineHours: number;
  signature: string;
  /** `open` habilita el turno offline; `closed` lo corta. */
  status: string;
  saldoTeoricoApertura: number;
  serverTimeSeen: string;
}

const SELECT_COLUMNS = `
  sesion_caja_id AS sesionCajaId,
  caja_id AS cajaId,
  agent_id AS agentId,
  pharmacy_id AS pharmacyId,
  serie_fiscal AS serieFiscal,
  opened_at AS openedAt,
  expires_at AS expiresAt,
  max_offline_hours AS maxOfflineHours,
  signature,
  status,
  saldo_teorico_apertura AS saldoTeoricoApertura,
  server_time_seen AS serverTimeSeen
`;

/**
 * Guarda (o reemplaza) la licencia de un turno. `server_time_seen` solo se
 * escribe aqui en la apertura; despues lo mueve `recordServerTimeSeen` y solo
 * hacia adelante.
 */
export function saveLease(driver: SqlDriver, lease: OfflineLease): void {
  driver.run(
    `INSERT INTO session_lease (sesion_caja_id, caja_id, agent_id, pharmacy_id, serie_fiscal,
       opened_at, expires_at, max_offline_hours, signature, status, saldo_teorico_apertura,
       server_time_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sesion_caja_id) DO UPDATE SET
       caja_id = excluded.caja_id,
       agent_id = excluded.agent_id,
       pharmacy_id = excluded.pharmacy_id,
       serie_fiscal = excluded.serie_fiscal,
       opened_at = excluded.opened_at,
       expires_at = excluded.expires_at,
       max_offline_hours = excluded.max_offline_hours,
       signature = excluded.signature,
       status = excluded.status,
       saldo_teorico_apertura = excluded.saldo_teorico_apertura`,
    [
      lease.sesionCajaId,
      lease.cajaId,
      lease.agentId,
      lease.pharmacyId,
      lease.serieFiscal,
      canonical(lease.openedAt),
      canonical(lease.expiresAt),
      lease.maxOfflineHours,
      lease.signature,
      lease.status,
      lease.saldoTeoricoApertura,
      canonical(lease.serverTimeSeen),
    ],
  );
}

/**
 * Lee la licencia de un turno. Sin `sesionCajaId` devuelve la del turno mas
 * reciente (la terminal atiende una caja a la vez).
 */
export function loadLease(driver: SqlDriver, sesionCajaId?: string): OfflineLease | null {
  const row =
    sesionCajaId === undefined
      ? driver.get<OfflineLease>(
          `SELECT ${SELECT_COLUMNS} FROM session_lease ORDER BY opened_at DESC, sesion_caja_id DESC LIMIT 1`,
        )
      : driver.get<OfflineLease>(
          `SELECT ${SELECT_COLUMNS} FROM session_lease WHERE sesion_caja_id = ?`,
          [sesionCajaId],
        );

  return row === undefined ? null : row;
}

/**
 * Borra la licencia local (una o todas).
 *
 * Cerrar un turno normalmente es `saveLease(..., { status: "closed" })`: conserva
 * la traza del turno. Esto es para el reinicio local de la terminal, donde la
 * licencia no debe sobrevivir.
 */
export function clearLease(driver: SqlDriver, sesionCajaId?: string): void {
  driver.transaction(() => {
    if (sesionCajaId === undefined) {
      // La licencia se va con su verificador de PIN: si quedara en `agent_cache`,
      // un turno cerrado seguiria autorizando acciones sensibles.
      driver.run("UPDATE agent_cache SET pin_hash = NULL");
      driver.run("DELETE FROM session_lease");
      return;
    }

    const fila = driver.get<{ agentId: string }>(
      "SELECT agent_id AS agentId FROM session_lease WHERE sesion_caja_id = ?",
      [sesionCajaId],
    );

    if (fila !== undefined) {
      driver.run("UPDATE agent_cache SET pin_hash = NULL WHERE id = ?", [fila.agentId]);
    }

    driver.run("DELETE FROM session_lease WHERE sesion_caja_id = ?", [sesionCajaId]);
  });
}

/**
 * ¿El lease habilita a operar sin internet en `nowIso`?
 *
 * Vence por dos vias y basta con que falle una:
 * 1. `expires_at`: el vencimiento formal que firmo el backend.
 * 2. `max_offline_hours` desde la apertura: el tope de horas sin red.
 *
 * Se calcula con la hora local y `server_time_seen`, la mayor de las dos. Falla
 * cerrado: un lease ausente, cerrado o con fechas ilegibles no habilita nada.
 */
export function isLeaseUsable(lease: OfflineLease | null | undefined, nowIso: string): boolean {
  if (!lease) {
    return false;
  }

  if (lease.status !== "open") {
    return false;
  }

  if (!Number.isFinite(lease.maxOfflineHours) || lease.maxOfflineHours <= 0) {
    return false;
  }

  const now = parseIso(nowIso);
  const opened = parseIso(lease.openedAt);
  const expires = parseIso(lease.expiresAt);
  const serverSeen = parseIso(lease.serverTimeSeen);

  if (now === null || opened === null || expires === null || serverSeen === null) {
    return false;
  }

  // H1: la hora del servidor es un piso. Atrasando el reloj no se recupera tiempo.
  const effective = Math.max(now, serverSeen);

  if (effective >= expires) {
    return false;
  }

  return effective - opened <= lease.maxOfflineHours * MS_PER_HOUR;
}

/**
 * Anota la ultima hora del servidor que vio esta terminal.
 *
 * Nunca retrocede: si llega una hora menor (respuesta vieja, reintento fuera de
 * orden, reloj del servidor que corrige hacia atras), la fila queda como estaba.
 * Es el guard de H1: sin esto, un cliente podria "devolver" el piso y reciclar el
 * lease.
 *
 * Devuelve cuantas licencias quedaron con la hora nueva (0 cuando el valor no
 * avanzo).
 */
export function recordServerTimeSeen(driver: SqlDriver, serverTimeIso: string): number {
  const seen = canonical(serverTimeIso);

  return driver.transaction(() => {
    const pending = driver.get<{ total: number }>(
      "SELECT count(*) AS total FROM session_lease WHERE server_time_seen < ?",
      [seen],
    );
    const total = pending === undefined ? 0 : pending.total;

    if (total === 0) {
      return 0;
    }

    driver.run("UPDATE session_lease SET server_time_seen = ? WHERE server_time_seen < ?", [
      seen,
      seen,
    ]);

    return total;
  });
}

function parseIso(value: string): number | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Normaliza a ISO-8601 UTC con milisegundos. Todas las fechas de la base quedan
 * comparables como texto, que es como se consultan.
 */
function canonical(value: string): string {
  const parsed = parseIso(value);

  if (parsed === null) {
    throw new Error(`fecha invalida en el lease: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
