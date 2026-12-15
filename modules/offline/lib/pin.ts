// Gate único de PIN offline para acciones sensibles (S18 / casos D3 y H5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El PIN sensible es el PIN propio del agente (no hay una credencial separada de
// supervisor): se valida contra el verificador PBKDF2 que el lease guardó en
// `agent_cache.pin_hash`. Ese verificador pertenece al agente y a la terminal, así
// que se conserva aunque la sesión o el turno se cierren (`clearLease` no lo
// borra). Todas las acciones sensibles pasan por `requireOfflinePin`: la bandeja
// (completar, sustituir, anular con devolución), el descuento sobre el límite y
// la aprobación de supervisor que levanta el tope anti abuso de stock.
//
// Reglas:
// - El PIN correcto reinicia la racha.
// - 3 fallos consecutivos bloquean el PIN del agente durante 5 minutos; el
//   bloqueo se guarda en SQLite y sobrevive a reiniciar la aplicación.
// - Durante el bloqueo ni el PIN correcto pasa: se informa cuántos minutos faltan.
// - Sin verificador configurado (o corrupto) la acción queda bloqueada con su
//   propio mensaje explícito y nunca se autoriza en silencio.
// - Cada intento se audita en `pin_attempt`.

import type { SqlDriver } from "./db/driver.ts";
import { parsePinVerifier, verifyPinAgainstVerifier } from "./pin-verifier.ts";
import { loadAgent } from "./repos/agent-cache.ts";
import { latestPinAttempt, recordPinAttempt } from "./repos/pin-attempts.ts";

export const MAX_PIN_ATTEMPTS = 3;
export const PIN_LOCK_MINUTES = 5;
const PIN_LOCK_MS = PIN_LOCK_MINUTES * 60_000;

export type PinCheckCode =
  | "ok"
  | "PIN_REQUIRED"
  | "PIN_INVALID"
  | "PIN_LOCKED"
  | "PIN_NOT_CONFIGURED";

const APPROVAL_BRAND: unique symbol = Symbol("offline.supervisorApproval");
const MINTED_APPROVALS = new WeakSet<object>();

/**
 * Aprobación de supervisor verificada con el PIN propio del agente offline. Solo
 * la acuña el gate de PIN cuando el PIN es correcto; lleva una marca interna
 * (símbolo no enumerable + registro en WeakSet + objeto congelado) que un booleano
 * o un objeto plano no pueden reproducir.
 */
export interface SupervisorApproval {
  readonly [APPROVAL_BRAND]: true;
  readonly agentId: string;
  readonly approvedAt: string;
}

export interface PinCheckResult {
  ok: boolean;
  code: PinCheckCode;
  message?: string;
  attemptsLeft?: number;
  remainingMinutes?: number;
  lockedUntil?: string | null;
  /** Presente solo cuando `ok` es true; es la única prueba que levanta topes. */
  approval?: SupervisorApproval;
}

function mintSupervisorApproval(agentId: string, approvedAt: string): SupervisorApproval {
  const approval = { agentId, approvedAt } as SupervisorApproval;

  Object.defineProperty(approval, APPROVAL_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.freeze(approval);
  MINTED_APPROVALS.add(approval);

  return approval;
}

/** Verifica que el valor sea una aprobación emitida por este gate de PIN. */
export function isSupervisorApproval(value: unknown): value is SupervisorApproval {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  if (!MINTED_APPROVALS.has(value)) {
    return false;
  }

  const approval = value as SupervisorApproval;

  return (
    approval[APPROVAL_BRAND] === true &&
    typeof approval.agentId === "string" &&
    typeof approval.approvedAt === "string"
  );
}

/**
 * Valida el PIN propio de `agentId` en `nowIso` y audita el intento.
 *
 * Es el único punto de validación de PIN offline: devolver el resultado a la
 * ruta/local que llama es lo que permite respuestas explícitas y distintas. El
 * verificador cacheado sigue disponible aunque no haya lease vigente.
 */
export function requireOfflinePin(
  driver: SqlDriver,
  agentId: string,
  pin: string | null | undefined,
  nowIso: string,
): PinCheckResult {
  const nowMs = Date.parse(nowIso);

  if (Number.isNaN(nowMs)) {
    throw new Error(`fecha invalida al validar el PIN offline: ${JSON.stringify(nowIso)}`);
  }

  const at = new Date(nowMs).toISOString();
  const agente = loadAgent(driver, agentId);
  const ultimo = latestPinAttempt(driver, agentId);

  let failedStreak = ultimo?.failedStreak ?? 0;
  let lockedUntil = ultimo?.lockedUntil ?? null;
  const lockedMs = lockedUntil === null ? null : Date.parse(lockedUntil);

  // 1. Bloqueo vigente: ni siquiera el PIN correcto pasa.
  if (lockedMs !== null && Number.isFinite(lockedMs) && lockedMs > nowMs) {
    const remainingMinutes = Math.max(1, Math.ceil((lockedMs - nowMs) / 60_000));

    recordPinAttempt(driver, {
      agentId,
      at,
      result: "locked",
      failedStreak,
      lockedUntil,
    });

    return {
      ok: false,
      code: "PIN_LOCKED",
      remainingMinutes,
      lockedUntil,
      message: `PIN bloqueado por demasiados intentos fallidos. Intenta de nuevo en ${remainingMinutes} ${remainingMinutes === 1 ? "minuto" : "minutos"}.`,
    };
  }

  // 2. El bloqueo venció: la racha arranca de cero para los intentos nuevos.
  if (lockedMs !== null) {
    failedStreak = 0;
    lockedUntil = null;
  }

  // 3. Sin PIN enviado no se consume un intento: es un error de la petición.
  if (typeof pin !== "string" || pin.trim() === "") {
    recordPinAttempt(driver, {
      agentId,
      at,
      result: "required",
      failedStreak,
      lockedUntil: null,
    });

    return {
      ok: false,
      code: "PIN_REQUIRED",
      message: "Esta acción requiere el PIN del agente.",
    };
  }

  // 4. Sin verificador válido no hay nada contra qué comparar: falla cerrado con
  // un mensaje explícito que no revela qué parte del verificador falló.
  const verifier = agente?.pinHash ?? null;

  if (typeof verifier !== "string" || parsePinVerifier(verifier) === null) {
    recordPinAttempt(driver, {
      agentId,
      at,
      result: "no_verifier",
      failedStreak,
      lockedUntil: null,
    });

    return {
      ok: false,
      code: "PIN_NOT_CONFIGURED",
      message:
        "El agente no tiene un PIN válido configurado en esta terminal: la acción queda bloqueada.",
    };
  }

  // 5. PIN correcto: autoriza y reinicia la racha.
  if (verifyPinAgainstVerifier(pin.trim(), verifier)) {
    recordPinAttempt(driver, {
      agentId,
      at,
      result: "ok",
      failedStreak: 0,
      lockedUntil: null,
    });

    return { ok: true, code: "ok", approval: mintSupervisorApproval(agentId, at) };
  }

  // 6. PIN incorrecto: suma a la racha y bloquea al llegar al tope.
  failedStreak += 1;

  if (failedStreak >= MAX_PIN_ATTEMPTS) {
    lockedUntil = new Date(nowMs + PIN_LOCK_MS).toISOString();

    recordPinAttempt(driver, {
      agentId,
      at,
      result: "locked",
      failedStreak,
      lockedUntil,
    });

    return {
      ok: false,
      code: "PIN_LOCKED",
      remainingMinutes: PIN_LOCK_MINUTES,
      lockedUntil,
      message: `PIN incorrecto. PIN bloqueado por ${MAX_PIN_ATTEMPTS} intentos fallidos; intenta de nuevo en ${PIN_LOCK_MINUTES} minutos.`,
    };
  }

  recordPinAttempt(driver, {
    agentId,
    at,
    result: "invalid",
    failedStreak,
    lockedUntil: null,
  });

  const attemptsLeft = MAX_PIN_ATTEMPTS - failedStreak;

  return {
    ok: false,
    code: "PIN_INVALID",
    attemptsLeft,
    message: `PIN incorrecto. ${attemptsLeft === 1 ? "Queda 1 intento" : `Quedan ${attemptsLeft} intentos`}.`,
  };
}
