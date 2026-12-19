// Emision y exigencia del permiso de turno (S3, S4, S6, S27 / casos A1, A4, H1,
// H2 de `odd/tasks/pos-offline-desktop.md`).
//
// Abrir caja exige internet: ahi el backend firma el lease con ed25519. El POS
// verifica la firma y lo guarda; desde ese momento puede vender sin red hasta
// que el lease venza. Sin lease verificable no hay venta offline: es la guarda
// que impide un turno sin dueno.
//
// S27/H1: cada verificacion local anota el chequeo (`recordLeaseClockCheck`), que
// avanza el contador monotono y la hora mas alta vista y falla cerrado si el
// reloj del equipo va hacia atras.
// S27/H2: el lease se exige contra la identidad local de la terminal (fila de
// `terminal`, escrita al emitir: id, farmacia y nombre de la maquina), y la clave
// publica sale de un ancla externa a la base cuando existe
// (`server/trust-anchor.ts`).

import type { SqlDriver } from "../lib/db/driver.ts";
import type { Forwarder } from "./forward.ts";
import { getMeta, RATE_META_KEY, setMeta } from "../lib/repos/meta.ts";
import {
  APP_UPDATE_REQUIRED_CODE,
  appVersionBlock,
  resolveAppVersion,
  type AppVersionBlock,
} from "../lib/app-version.ts";
import {
  CLOCK_TAMPERED_CODE,
  CLOCK_TAMPERED_MESSAGE,
  LEASE_PHARMACY_MISMATCH_CODE,
  LEASE_PHARMACY_MISMATCH_MESSAGE,
  LEASE_TERMINAL_MISMATCH_CODE,
  LEASE_TERMINAL_MISMATCH_MESSAGE,
  isLeaseUsable,
  loadLease,
  recordLeaseClockCheck,
  recordServerTimeSeen,
  saveLease,
  type OfflineLease,
} from "../lib/repos/lease.ts";
import {
  currentMachineName,
  loadLocalTerminal,
  resolveLocalTerminalId,
  saveLocalTerminal,
} from "../lib/repos/terminal.ts";
import { setAgentPinVerifier } from "../lib/repos/agent-cache.ts";
import { refreshCatalog } from "./catalog-sync.ts";
import { verifyLeaseSignature } from "./lease-verify.ts";
import { PUBKEY_META_KEY, resolveLeaseTrustAnchor } from "./trust-anchor.ts";

const PAYLOAD_KEY = "lease_payload";

/** Codigo del rechazo cuando no hay turno offline vigente. */
export const NO_SESSION_CODE = "NO_SESSION";
export const NO_SESSION_MESSAGE =
  "No hay turno offline vigente: se necesita internet para abrir caja";

/** Codigo del rechazo cuando el permiso no verifica en esta terminal (H2). */
export const LEASE_INVALID_CODE = "LEASE_INVALID";
export const LEASE_INVALID_MESSAGE =
  "El permiso de turno no es válido en esta terminal (firma no verificada): no se puede operar sin internet. Abre un turno nuevo con internet en esta terminal.";

/** Codigo del rechazo cuando la base local no deja verificar el turno. */
export const LEASE_UNVERIFIABLE_CODE = "LEASE_UNVERIFIABLE";

/** Codigo del corte cuando la aplicacion es anterior al `min_app_version` (F6). */
export { APP_UPDATE_REQUIRED_CODE };

export type { AppVersionBlock };

export interface IssueLeaseInput {
  sesionCajaId: string;
  terminalId?: string;
  maxOfflineHours?: number;
  now: string;
  /** Cabeceras hacia el backend (el token de la sesion ya resuelto). */
  headers: Record<string, string>;
}

export type IssueLeaseResult =
  | { ok: true; lease: OfflineLease }
  | {
      ok: false;
      code: "BACKEND" | "NOT_CONFIGURED" | "BAD_LEASE" | "APP_UPDATE_REQUIRED";
      message: string;
    };

interface LeasePayload {
  sesion_caja_id?: string;
  caja_id?: string;
  agent_id?: string;
  pharmacy_id?: string;
  terminal_id?: string;
  group_id?: string;
  agent_pin_verifier?: unknown;
  monto_apertura_ves?: number;
  monto_apertura_usd?: number;
  serie_fiscal?: string;
  reserva_fiscal?: { serie?: string; desde?: number; hasta?: number };
  issued_at?: string;
  expires_at?: string;
  max_offline_hours?: number;
  /** Contrato minimo del backend: una app anterior no opera sin red (F6). */
  min_app_version?: string;
  signature?: string;
}

function s(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Pide el lease al backend, verifica la firma con el ancla de confianza y lo
 * guarda junto con la identidad local de la terminal.
 */
export async function issueLease(
  driver: SqlDriver,
  forwarder: Forwarder,
  input: IssueLeaseInput,
): Promise<IssueLeaseResult> {
  let pubkey = resolveLeaseTrustAnchor(driver);

  if (pubkey === null) {
    const respuesta = await forwarder.forward({
      url: "/admin/sesiones/lease-pubkey",
      method: "GET",
      headers: input.headers,
    });

    if (!respuesta.ok) {
      return { ok: false, code: "BACKEND", message: respuesta.message };
    }

    if (respuesta.status !== 200) {
      return { ok: false, code: "NOT_CONFIGURED", message: `el backend respondio ${respuesta.status}` };
    }

    const cuerpo = respuesta.body as { publicKey?: unknown } | null;
    const recibida = s(cuerpo?.publicKey);

    if (recibida === "") {
      return { ok: false, code: "NOT_CONFIGURED", message: "el backend no devolvio clave publica" };
    }

    setMeta(driver, PUBKEY_META_KEY, recibida);
    pubkey = { key: recibida, source: "db", degraded: true };
  }

  // D8/S27: la terminal local es lo que se manda al backend y queda persistido
  // como identidad propia. Si no viene explicita: entorno del equipo o hostname.
  const localTerminalId = resolveLocalTerminalId(input.terminalId);

  const creado = await forwarder.forward({
    url: `/admin/sesiones/${encodeURIComponent(input.sesionCajaId)}/lease`,
    method: "POST",
    data: {
      terminal_id: localTerminalId,
      max_offline_hours: input.maxOfflineHours ?? null,
    },
    headers: input.headers,
  });

  if (!creado.ok) {
    return { ok: false, code: "BACKEND", message: creado.message };
  }

  if (creado.status !== 200) {
    return { ok: false, code: "BACKEND", message: `el backend respondio ${creado.status}` };
  }

  const payload = (creado.body ?? {}) as LeasePayload;

  // La firma cubre el objeto completo tal como lo devolvio el backend.
  if (!verifyLeaseSignature(payload as Record<string, unknown>, pubkey.key)) {
    return { ok: false, code: "BAD_LEASE", message: "la firma del permiso no verifica" };
  }

  const pharmacyId = s(payload.pharmacy_id).trim();
  const terminalId = s(payload.terminal_id).trim();

  // S27/H2: un permiso sin terminal o sin farmacia no queda atado a nada y no se
  // acepta. Tampoco se acepta uno que el backend ato a otra terminal.
  if (terminalId === "" || pharmacyId === "") {
    return {
      ok: false,
      code: "BAD_LEASE",
      message: "el permiso no esta atado a una terminal y una farmacia",
    };
  }

  if (terminalId !== localTerminalId) {
    return {
      ok: false,
      code: "BAD_LEASE",
      message: "el permiso quedo atado a otra terminal que la local",
    };
  }

  const sesionCajaId = s(payload.sesion_caja_id) || input.sesionCajaId;
  const issuedAt = s(payload.issued_at) || input.now;

  const lease: OfflineLease = {
    sesionCajaId,
    cajaId: s(payload.caja_id),
    agentId: s(payload.agent_id),
    pharmacyId,
    terminalId,
    serieFiscal: s(payload.serie_fiscal) || null,
    openedAt: issuedAt,
    expiresAt: s(payload.expires_at),
    maxOfflineHours:
      typeof payload.max_offline_hours === "number" ? payload.max_offline_hours : 0,
    signature: s(payload.signature),
    status: "open",
    saldoTeoricoApertura:
      typeof payload.monto_apertura_ves === "number" && Number.isFinite(payload.monto_apertura_ves)
        ? payload.monto_apertura_ves
        : 0,
    saldoTeoricoAperturaUsd:
      typeof payload.monto_apertura_usd === "number" && Number.isFinite(payload.monto_apertura_usd)
        ? payload.monto_apertura_usd
        : 0,
    serverTimeSeen: issuedAt,
    // H1: la marca del reloj arranca en la hora firmada por el backend.
    highestTimeSeen: issuedAt,
    clockChecks: 0,
  };

  saveLease(driver, lease);
  setMeta(driver, PAYLOAD_KEY, JSON.stringify(payload));

  try {
    const reserva = payload.reserva_fiscal;
    if (
      reserva !== undefined &&
      typeof reserva.serie === "string" &&
      typeof reserva.desde === "number" &&
      typeof reserva.hasta === "number" &&
      reserva.serie.trim() !== "" &&
      Number.isInteger(reserva.desde) &&
      Number.isInteger(reserva.hasta) &&
      reserva.hasta >= reserva.desde
    ) {
      const { saveFiscalReservation } = await import("../lib/repos/fiscal-reserva.ts");
      saveFiscalReservation(driver, {
        sesionCajaId,
        serie: reserva.serie.trim(),
        desde: reserva.desde,
        hasta: reserva.hasta,
      });
    } else {
      const { clearFiscalReservation } = await import("../lib/repos/fiscal-reserva.ts");
      clearFiscalReservation(driver);
    }
  } catch {
    // Un bloque malformado no invalida el lease firmado; el POS avisa al emitir.
  }

  // S27/H2: identidad local de la terminal y de la maquina que abrio el turno.
  // El lease solo verifica contra esta fila; una base copiada a otra PC o con
  // otro id de terminal no verifica.
  saveLocalTerminal(driver, {
    id: localTerminalId,
    pharmacyId,
    groupId: s(payload.group_id),
    cajaId: lease.cajaId,
    fiscalSerie: lease.serieFiscal,
    hostname: currentMachineName(),
    createdAt: issuedAt,
  });

  // F6/S28: el lease trae el `min_app_version` firmado. Si esta aplicacion es
  // anterior, la terminal queda cortada con el mensaje explicito de actualizar.
  // El lease y la identidad local quedan guardados como traza (y para que el
  // portero pueda repetir el mismo corte en cada operacion offline).
  const bloqueoVersion = appVersionBlock(
    payload.min_app_version,
    resolveAppVersion(),
  );

  if (bloqueoVersion !== null) {
    return { ok: false, code: APP_UPDATE_REQUIRED_CODE, message: bloqueoVersion.message };
  }

  // S18: el verificador PBKDF2 del PIN viene dentro del payload firmado. Se
  // guarda en el agente del lease (o se limpia si el agente no tiene PIN) para
  // que `requireOfflinePin` lo use sin red.
  if (lease.agentId !== "") {
    const verifier = s(payload.agent_pin_verifier);
    const cachedAtMs = Date.parse(issuedAt);
    setAgentPinVerifier(
      driver,
      lease.agentId,
      verifier === "" ? null : verifier,
      Number.isNaN(cachedAtMs) ? undefined : new Date(cachedAtMs).toISOString(),
    );
  }

  recordServerTimeSeen(driver, issuedAt);

  // D1/D2/S23: la tasa vigente al abrir turno queda congelada en `meta.rate`.
  // Es la que vende el turno completo aunque el POS reciba una tasa nueva; si la
  // consulta falla no se bloquea el turno ni se pisa una tasa anterior.
  await congelarTasa(driver, forwarder, input);

  // S22/S3: al abrir turno con red se baja el catalogo de la farmacia y se
  // guarda con su TTL. Un fallo de la descarga no bloquea el turno ni la venta:
  // queda el catalogo anterior (si habia) y el refresco periodico reintenta.
  try {
    await refreshCatalog(driver, forwarder, {
      pharmacyId: lease.pharmacyId,
      headers: input.headers,
      now: issuedAt,
    });
  } catch {
    // El catalogo es cache: nunca tumba la apertura del turno.
  }

  return { ok: true, lease };
}

/**
 * Pide la tasa al backend con la misma llamada que el POS online (`/Rate`,
 * `Moneda: USD`, fecha valor) y la guarda como TEXT en `meta.rate`.
 */
async function congelarTasa(
  driver: SqlDriver,
  forwarder: Forwarder,
  input: IssueLeaseInput,
): Promise<void> {
  try {
    const respuesta = await forwarder.forward({
      url: "/Rate",
      method: "GET",
      data: { Moneda: "USD", Fechavalor: fechaValor(input.now) },
      headers: input.headers,
    });

    if (!respuesta.ok || respuesta.status < 200 || respuesta.status >= 300) {
      return;
    }

    const tasa = extraerTasa(respuesta.body);

    if (tasa !== null) {
      setMeta(driver, RATE_META_KEY, tasa);
    }
  } catch {
    // La tasa congelada es una mejora del turno: un fallo no tumba una apertura
    // ya firmada. El POS conserva la tasa que ya traia en cada venta.
  }
}

function extraerTasa(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }

  const registro = body as Record<string, unknown>;
  const anidado =
    typeof registro.data === "object" &&
    registro.data !== null &&
    !Array.isArray(registro.data)
      ? (registro.data as Record<string, unknown>)
      : null;
  const crudo = registro.tipocambio ?? registro.tipoCambio ?? anidado?.tipocambio ?? anidado?.tipoCambio;

  if (typeof crudo !== "string" && typeof crudo !== "number") {
    return null;
  }

  const texto = String(crudo).trim();
  const numero = Number(texto);

  if (texto === "" || !Number.isFinite(numero) || numero <= 0) {
    return null;
  }

  return texto;
}

function fechaValor(nowIso: string): string {
  const parsed = Date.parse(nowIso);
  const fecha = Number.isNaN(parsed) ? new Date() : new Date(parsed);

  return fecha.toISOString().slice(0, 10);
}

/** Resultado del portero del lease: siempre con codigo y mensaje para el cajero. */
export interface LeaseGateResult {
  ok: boolean;
  code: string;
  message: string;
}

function sinTurno(): LeaseGateResult {
  return { ok: false, code: NO_SESSION_CODE, message: NO_SESSION_MESSAGE };
}

function permisoInvalido(): LeaseGateResult {
  return { ok: false, code: LEASE_INVALID_CODE, message: LEASE_INVALID_MESSAGE };
}

/**
 * Portero unico del lease: `true` solo si el turno tiene un permiso vigente,
 * firmado con el ancla de confianza, atado a esta terminal y farmacia y con el
 * reloj del equipo coherente con la ultima hora observada.
 *
 * Cualquier duda devuelve `false` con su codigo y mensaje en espanol (A1, A4,
 * H1, H2, S27). En cada llamada se anota el chequeo local (`clock_checks` y
 * `highest_time_seen`), no solo al emitir.
 */
export function leaseGate(
  driver: SqlDriver,
  nowIso: string,
  sesionCajaId?: string,
): LeaseGateResult {
  const lease = loadLease(driver, sesionCajaId);

  if (lease === null) {
    return sinTurno();
  }

  // H1: el reloj primero. Cada chequeo local avanza el contador monotono y la
  // hora mas alta vista; ir hacia atras falla cerrado.
  let reloj;
  try {
    reloj = recordLeaseClockCheck(driver, nowIso, lease.sesionCajaId);
  } catch (error) {
    return {
      ok: false,
      code: LEASE_UNVERIFIABLE_CODE,
      message: `No se pudo verificar el turno offline en la base local: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (reloj === null) {
    return sinTurno();
  }

  if (!reloj.ok) {
    return {
      ok: false,
      code: reloj.code ?? CLOCK_TAMPERED_CODE,
      message: reloj.message ?? CLOCK_TAMPERED_MESSAGE,
    };
  }

  // H2: el lease tiene que pertenecer a esta terminal y a esta farmacia. La
  // identidad local incluye el nombre de la maquina: una base copiada a otra PC
  // no verifica.
  const local = loadLocalTerminal(driver);

  if (
    local === null ||
    lease.terminalId === "" ||
    lease.terminalId !== local.id ||
    local.hostname !== currentMachineName()
  ) {
    return {
      ok: false,
      code: LEASE_TERMINAL_MISMATCH_CODE,
      message: LEASE_TERMINAL_MISMATCH_MESSAGE,
    };
  }

  if (lease.pharmacyId === "" || lease.pharmacyId !== local.pharmacyId) {
    return {
      ok: false,
      code: LEASE_PHARMACY_MISMATCH_CODE,
      message: LEASE_PHARMACY_MISMATCH_MESSAGE,
    };
  }

  // H2: la firma se verifica con el ancla externa cuando existe; la copia en la
  // base es solo el respaldo degradado.
  const ancla = resolveLeaseTrustAnchor(driver);
  const payload = getMeta(driver, PAYLOAD_KEY);

  if (ancla === null || payload === null) {
    return permisoInvalido();
  }

  let firmaValida = false;
  let payloadFirmado: Record<string, unknown> | null = null;

  try {
    payloadFirmado = JSON.parse(payload) as Record<string, unknown>;
    firmaValida = verifyLeaseSignature(payloadFirmado, ancla.key);
  } catch {
    firmaValida = false;
  }

  if (!firmaValida || payloadFirmado === null) {
    return permisoInvalido();
  }

  // H2/S1: los campos que deciden la vigencia (vencimiento, horas offline,
  // sesion, terminal, farmacia, agente) tienen que ser EXACTAMENTE los que
  // cubre la firma. Si no, editar session_lease extenderia el lease sin tocar
  // la firma.
  if (!payloadCoincideConFila(payloadFirmado, lease)) {
    return permisoInvalido();
  }

  // F6/S28: `min_app_version` viaja en el payload firmado. Si esta terminal es
  // anterior, se corta antes de mirar el vencimiento: el cajero tiene que ver
  // que actualice, no un mensaje de turno vencido que no puede resolver.
  const bloqueoVersion = leaseAppVersionBlock(driver);

  if (bloqueoVersion !== null) {
    return { ok: false, code: bloqueoVersion.code, message: bloqueoVersion.message };
  }

  if (!isLeaseUsable(lease, nowIso)) {
    return sinTurno();
  }

  return { ok: true, code: "OK", message: "" };
}

/**
 * Compara los campos firmados del lease con la fila local que usa
 * `isLeaseUsable`. Cualquier discrepancia (o fecha ilegible) invalida el
 * permiso: la fila es solo una copia de lo que la firma cubre.
 */
function payloadCoincideConFila(payload: Record<string, unknown>, lease: OfflineLease): boolean {
  const sesion = s(payload.sesion_caja_id).trim();
  if (sesion === "" || sesion !== lease.sesionCajaId) return false;
  if (s(payload.caja_id) !== lease.cajaId) return false;
  if (s(payload.agent_id) !== lease.agentId) return false;
  if (s(payload.pharmacy_id) !== lease.pharmacyId) return false;
  if (s(payload.terminal_id) !== lease.terminalId) return false;
  if (typeof payload.max_offline_hours !== "number" || payload.max_offline_hours !== lease.maxOfflineHours) {
    return false;
  }

  const issued = fechaMs(payload.issued_at);
  const expires = fechaMs(payload.expires_at);
  const opened = fechaMs(lease.openedAt);
  const expiry = fechaMs(lease.expiresAt);

  return issued !== null && expires !== null && issued === opened && expires === expiry;
}

function fechaMs(valor: unknown): number | null {
  if (typeof valor !== "string" || valor.trim() === "") return null;
  const ms = Date.parse(valor);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Bloqueo por `min_app_version` del lease guardado (F6/S28), o `null` si la
 * terminal cumple el contrato o no hay minimo declarado.
 *
 * Se lee del payload FIRMADO que guarda la emision (`meta.lease_payload`): un
 * valor editado a mano en la base no verifica la firma y no llega hasta aca. Un
 * payload ilegible no inventa un bloqueo.
 */
export function leaseAppVersionBlock(driver: SqlDriver): AppVersionBlock | null {
  try {
    const payload = getMeta(driver, PAYLOAD_KEY);

    if (payload === null) {
      return null;
    }

    const parsed = JSON.parse(payload) as { min_app_version?: unknown };

    return appVersionBlock(parsed?.min_app_version, resolveAppVersion());
  } catch {
    return null;
  }
}

/**
 * `true` solo si el turno tiene un permiso vigente, con firma valida y sin
 * vencer. Cualquier duda devuelve `false`: sin lease verificado no se vende
 * offline (A1, A4, H2). Para el codigo y el mensaje explicitos usar `leaseGate`.
 */
export function leaseAllowsOffline(
  driver: SqlDriver,
  nowIso: string,
  sesionCajaId?: string,
): boolean {
  return leaseGate(driver, nowIso, sesionCajaId).ok;
}
