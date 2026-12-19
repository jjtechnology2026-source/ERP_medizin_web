// Lease del turno offline (S3, S4, S7, S27 / casos A3, A4, H1, H2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El lease es la licencia para vender sin internet: la emite el backend al abrir
// caja y el POS la guarda firmada. Vive en `session_lease`, una fila por turno.
//
// ANTI-MANIPULACION DEL RELOJ (H1, S27): la fecha que manda no es la del sistema
// operativo.
// - `server_time_seen` guarda la ultima hora que confirmo el servidor y solo
//   avanza (`recordServerTimeSeen`).
// - `highest_time_seen` guarda la hora local mas alta que esta terminal observo
//   en CUALQUIER chequeo del lease, y `clock_checks` es el contador monotono de
//   chequeos: los dos los escribe `recordLeaseClockCheck` en cada verificacion
//   local, no solo al emitir.
// - Si el reloj observado va hacia atras respecto de `highest_time_seen`, el
//   chequeo FALLA CERRADO con `CLOCK_TAMPERED_CODE` y un mensaje en espanol: el
//   turno queda bloqueado para operar sin internet. La marca no retrocede, asi
//   que insistir con el reloj atrasado no recupera la licencia.
// - Salida segura documentada: abrir un turno nuevo CON INTERNET. La emision
//   (`saveLease`) reinicia la marca con la hora firmada por el backend, que es
//   la unica fuente confiable despues de una manipulacion.
//
// ATADO A LA TERMINAL Y LA FARMACIA (H2, S27): `terminal_id` y `pharmacy_id`
// viajan firmados en el lease. La identidad local (fila de `terminal`, escrita
// al emitir) es contra la que se comparan antes de habilitar cualquier uso.

import type { SqlDriver } from "../db/driver.ts";
import { openField, sealField } from "../db/field-crypto.ts";

const MS_PER_HOUR = 3_600_000;

/** Codigo explicito del rechazo por reloj manipulado (H1, S27). */
export const CLOCK_TAMPERED_CODE = "CLOCK_TAMPERED";

/**
 * Mensaje para el cajero cuando el reloj del equipo va hacia atras. Nombra el
 * sintoma (reloj manipulado / hora invalida) y la salida segura: abrir un turno
 * nuevo con internet.
 */
export const CLOCK_TAMPERED_MESSAGE =
  "Reloj del equipo manipulado (hora inválida): el turno queda bloqueado para operar sin internet. Abre un turno nuevo con internet en esta terminal para restablecer el reloj y seguir operando.";

/** Codigo del rechazo cuando el lease es de otra terminal (H2, S27). */
export const LEASE_TERMINAL_MISMATCH_CODE = "LEASE_TERMINAL_MISMATCH";

export const LEASE_TERMINAL_MISMATCH_MESSAGE =
  "El permiso de turno pertenece a otra terminal o esta base se copió a otra máquina: no se puede operar sin internet. Abre un turno nuevo con internet en esta terminal.";

/** Codigo del rechazo cuando el lease es de otra farmacia (H2, S27). */
export const LEASE_PHARMACY_MISMATCH_CODE = "LEASE_PHARMACY_MISMATCH";

export const LEASE_PHARMACY_MISMATCH_MESSAGE =
  "El permiso de turno pertenece a otra farmacia: no se puede operar sin internet. Abre un turno nuevo con internet en esta farmacia.";

export interface OfflineLease {
  sesionCajaId: string;
  cajaId: string;
  agentId: string;
  pharmacyId: string;
  /** Terminal a la que el backend ato el permiso (H2, S27). */
  terminalId: string;
  serieFiscal: string | null;
  openedAt: string;
  expiresAt: string;
  maxOfflineHours: number;
  signature: string;
  /** `open` habilita el turno offline; `closed` lo corta. */
  status: string;
  saldoTeoricoApertura: number;
  /** Fondo de apertura en USD (firmado en el lease). */
  saldoTeoricoAperturaUsd?: number;
  serverTimeSeen: string;
  /** Hora local mas alta observada en un chequeo del lease (H1, S27). */
  highestTimeSeen: string;
  /** Contador monotono de chequeos locales del lease (H1, S27). */
  clockChecks: number;
}

const SELECT_COLUMNS = `
  sesion_caja_id AS sesionCajaId,
  caja_id AS cajaId,
  agent_id AS agentId,
  pharmacy_id AS pharmacyId,
  terminal_id AS terminalId,
  serie_fiscal AS serieFiscal,
  opened_at AS openedAt,
  expires_at AS expiresAt,
  max_offline_hours AS maxOfflineHours,
  signature,
  status,
  saldo_teorico_apertura AS saldoTeoricoApertura,
  saldo_teorico_apertura_usd AS saldoTeoricoAperturaUsd,
  server_time_seen AS serverTimeSeen,
  highest_time_seen AS highestTimeSeen,
  clock_checks AS clockChecks
`;

/**
 * Guarda (o reemplaza) la licencia de un turno.
 *
 * `server_time_seen`, `highest_time_seen` y `clock_checks` se escriben aqui en
 * la apertura: la emision es online y la hora firmada por el backend es la unica
 * fuente confiable, asi que es tambien la salida segura tras una manipulacion
 * del reloj (H1). Despues los mueve `recordServerTimeSeen` (hora del servidor) y
 * `recordLeaseClockCheck` (chequeo local).
 */
export function saveLease(driver: SqlDriver, lease: OfflineLease): void {
  const serverTimeSeen = canonical(lease.serverTimeSeen);
  const highestTimeSeen = canonical(
    lease.highestTimeSeen === undefined || lease.highestTimeSeen === ""
      ? lease.serverTimeSeen
      : lease.highestTimeSeen,
  );
  const clockChecks =
    Number.isInteger(lease.clockChecks) && lease.clockChecks >= 0 ? lease.clockChecks : 0;

  driver.run(
    `INSERT INTO session_lease (sesion_caja_id, caja_id, agent_id, pharmacy_id, terminal_id,
       serie_fiscal, opened_at, expires_at, max_offline_hours, signature, status,
       saldo_teorico_apertura, saldo_teorico_apertura_usd, server_time_seen, highest_time_seen, clock_checks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sesion_caja_id) DO UPDATE SET
       caja_id = excluded.caja_id,
       agent_id = excluded.agent_id,
       pharmacy_id = excluded.pharmacy_id,
       terminal_id = excluded.terminal_id,
       serie_fiscal = excluded.serie_fiscal,
       opened_at = excluded.opened_at,
       expires_at = excluded.expires_at,
       max_offline_hours = excluded.max_offline_hours,
       signature = excluded.signature,
       status = excluded.status,
       saldo_teorico_apertura = excluded.saldo_teorico_apertura,
       saldo_teorico_apertura_usd = excluded.saldo_teorico_apertura_usd,
       server_time_seen = excluded.server_time_seen,
       highest_time_seen = excluded.highest_time_seen,
       clock_checks = excluded.clock_checks`,
    [
      lease.sesionCajaId,
      lease.cajaId,
      lease.agentId,
      lease.pharmacyId,
      lease.terminalId ?? "",
      lease.serieFiscal,
      canonical(lease.openedAt),
      canonical(lease.expiresAt),
      lease.maxOfflineHours,
      sealField(driver, lease.signature),
      lease.status,
      lease.saldoTeoricoApertura,
      Number(lease.saldoTeoricoAperturaUsd) || 0,
      serverTimeSeen,
      highestTimeSeen,
      clockChecks,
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

  return row === undefined ? null : { ...row, signature: openField(driver, row.signature) };
}

/**
 * Borra la licencia local (una o todas).
 *
 * Cerrar un turno normalmente es `saveLease(..., { status: "closed" })`: conserva
 * la traza del turno. Esto es para el reinicio local de la terminal, donde la
 * licencia no debe sobrevivir.
 *
 * NO borra `agent_cache.pin_hash`: el verificador PBKDF2 del PIN pertenece al
 * agente y a la terminal, no a la vida del lease. Si la sesión se cierra por sí
 * sola, el mismo agente sigue pudiendo autorizar acciones sensibles con su PIN.
 */
/**
 * Marca un turno como cerrado conservando su traza. Lo usa el cierre confirmado
 * por el backend: el turno deja de estar abierto para el portero de
 * actualizacion, para `/sesiones/activa` offline y para `leaseGate`.
 */
export function markLeaseClosed(driver: SqlDriver, sesionCajaId?: string): void {
  if (sesionCajaId === undefined) {
    driver.run("UPDATE session_lease SET status = 'closed' WHERE status = 'open'");
    return;
  }

  driver.run("UPDATE session_lease SET status = 'closed' WHERE sesion_caja_id = ?", [sesionCajaId]);
}

export function clearLease(driver: SqlDriver, sesionCajaId?: string): void {
  if (sesionCajaId === undefined) {
    driver.run("DELETE FROM session_lease");
    return;
  }

  driver.run("DELETE FROM session_lease WHERE sesion_caja_id = ?", [sesionCajaId]);
}

/**
 * Marca del reloj del lease: la mayor hora que la terminal ya observo. Las filas
 * migradas desde el esquema viejo no tienen valor y caen a `server_time_seen`.
 */
function highestOf(lease: OfflineLease): string {
  return typeof lease.highestTimeSeen === "string" && lease.highestTimeSeen.trim() !== ""
    ? lease.highestTimeSeen
    : lease.serverTimeSeen;
}

/**
 * ¿El lease habilita a operar sin internet en `nowIso`?
 *
 * Vence por tres vias y basta con que falle una:
 * 1. `expires_at`: el vencimiento formal que firmo el backend.
 * 2. `max_offline_hours` desde la apertura: el tope de horas sin red.
 * 3. Reloj hacia atras: si `nowIso` es anterior a la ultima hora observada
 *    (`highest_time_seen`), la hora no es confiable y falla cerrado (H1).
 *
 * Falla cerrado: un lease ausente, cerrado o con fechas ilegibles no habilita
 * nada.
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
  const highest = parseIso(highestOf(lease));

  if (now === null || opened === null || expires === null || serverSeen === null || highest === null) {
    return false;
  }

  // H1: el reloj hacia atras respecto de la ultima hora observada es
  // manipulacion: no habilita nada.
  if (now < highest) {
    return false;
  }

  // H1: la hora del servidor y la marca local son un piso.
  const effective = Math.max(now, serverSeen, highest);

  if (effective >= expires) {
    return false;
  }

  return effective - opened <= lease.maxOfflineHours * MS_PER_HOUR;
}

/** Resultado de anotar un chequeo local del lease (H1, S27). */
export interface LeaseClockCheck {
  ok: boolean;
  /** `CLOCK_TAMPERED_CODE` cuando el reloj va hacia atras. */
  code?: string;
  message?: string;
  highestTimeSeen: string;
  clockChecks: number;
}

/**
 * Anota el chequeo local del lease: es lo que corre en CADA verificacion, no
 * solo al emitir (H1, S27).
 *
 * - El contador `clock_checks` sube siempre, incluso cuando el chequeo se
 *   rechaza: es monotono y prueba que la verificacion corrio.
 * - `highest_time_seen` solo avanza. Si la hora observada es anterior a la
 *   marca, el chequeo devuelve `ok: false` con `CLOCK_TAMPERED_CODE` y la marca
 *   queda intacta (falla cerrado).
 * - Una hora ilegible tambien falla cerrado.
 *
 * Devuelve `null` si no hay licencia que verificar.
 */
export function recordLeaseClockCheck(
  driver: SqlDriver,
  nowIso: string,
  sesionCajaId?: string,
): LeaseClockCheck | null {
  const lease = loadLease(driver, sesionCajaId);

  if (lease === null) {
    return null;
  }

  const highestCrudo = highestOf(lease);
  const highestMs = parseIso(highestCrudo);
  const highest = highestMs === null ? highestCrudo : new Date(highestMs).toISOString();
  const nowMs = parseIso(nowIso);

  return driver.transaction(() => {
    if (nowMs === null) {
      const checks = incrementarChequeos(driver, lease.sesionCajaId);

      return {
        ok: false,
        code: CLOCK_TAMPERED_CODE,
        message: CLOCK_TAMPERED_MESSAGE,
        highestTimeSeen: highest,
        clockChecks: checks,
      };
    }

    const now = new Date(nowMs).toISOString();

    if (highestMs === null || nowMs < highestMs) {
      const checks = incrementarChequeos(driver, lease.sesionCajaId);

      return {
        ok: false,
        code: CLOCK_TAMPERED_CODE,
        message: CLOCK_TAMPERED_MESSAGE,
        highestTimeSeen: highest,
        clockChecks: checks,
      };
    }

    driver.run(
      "UPDATE session_lease SET highest_time_seen = ?, clock_checks = clock_checks + 1 WHERE sesion_caja_id = ?",
      [now, lease.sesionCajaId],
    );

    return {
      ok: true,
      highestTimeSeen: now,
      clockChecks: contadorDeChequeos(lease) + 1,
    };
  });
}

function contadorDeChequeos(lease: OfflineLease): number {
  return Number.isInteger(lease.clockChecks) && lease.clockChecks >= 0 ? lease.clockChecks : 0;
}

/** Sube el contador monotono sin mover la marca y devuelve el valor nuevo. */
function incrementarChequeos(driver: SqlDriver, sesionCajaId: string): number {
  driver.run("UPDATE session_lease SET clock_checks = clock_checks + 1 WHERE sesion_caja_id = ?", [
    sesionCajaId,
  ]);

  const fila = driver.get<{ clockChecks: number | bigint | null }>(
    "SELECT clock_checks AS clockChecks FROM session_lease WHERE sesion_caja_id = ?",
    [sesionCajaId],
  );

  return typeof fila?.clockChecks === "bigint"
    ? Number(fila.clockChecks)
    : (fila?.clockChecks ?? 0);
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
