// Emision y exigencia del permiso de turno (S3, S4, S6 / casos A1, A4, H1, H2
// de `odd/tasks/pos-offline-desktop.md`).
//
// Abrir caja exige internet: ahi el backend firma el lease con ed25519. El POS
// verifica la firma y lo guarda; desde ese momento puede vender sin red hasta
// que el lease venza. Sin lease verificable no hay venta offline: es la guarda
// que impide un turno sin dueno.

import { hostname } from "node:os";
import type { SqlDriver } from "../lib/db/driver.ts";
import type { Forwarder } from "./forward.ts";
import { getMeta, RATE_META_KEY, setMeta } from "../lib/repos/meta.ts";
import {
  isLeaseUsable,
  loadLease,
  recordServerTimeSeen,
  saveLease,
  type OfflineLease,
} from "../lib/repos/lease.ts";
import { setAgentPinVerifier } from "../lib/repos/agent-cache.ts";
import { refreshCatalog } from "./catalog-sync.ts";
import { verifyLeaseSignature } from "./lease-verify.ts";

const PUBKEY_KEY = "lease_pubkey";
const PAYLOAD_KEY = "lease_payload";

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
  | { ok: false; code: "BACKEND" | "NOT_CONFIGURED" | "BAD_LEASE"; message: string };

interface LeasePayload {
  sesion_caja_id?: string;
  caja_id?: string;
  agent_id?: string;
  pharmacy_id?: string;
  agent_pin_verifier?: unknown;
  issued_at?: string;
  expires_at?: string;
  max_offline_hours?: number;
  signature?: string;
}

function s(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Pide la clave publica (una vez, queda en `meta`), pide el lease al backend,
 * verifica la firma y lo guarda.
 */
export async function issueLease(
  driver: SqlDriver,
  forwarder: Forwarder,
  input: IssueLeaseInput,
): Promise<IssueLeaseResult> {
  let pubkey = getMeta(driver, PUBKEY_KEY);

  if (!pubkey) {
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
    pubkey = s(cuerpo?.publicKey);

    if (pubkey === "") {
      return { ok: false, code: "NOT_CONFIGURED", message: "el backend no devolvio clave publica" };
    }

    setMeta(driver, PUBKEY_KEY, pubkey);
  }

  const creado = await forwarder.forward({
    url: `/admin/sesiones/${encodeURIComponent(input.sesionCajaId)}/lease`,
    method: "POST",
    data: {
      // D8: si el POS no manda terminal, se usa el nombre del equipo: el lease
      // tiene que quedar atado a algo concreto para poder auditar despues.
      terminal_id: input.terminalId ?? hostname(),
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
  if (!verifyLeaseSignature(payload as Record<string, unknown>, pubkey)) {
    return { ok: false, code: "BAD_LEASE", message: "la firma del permiso no verifica" };
  }

  const sesionCajaId = s(payload.sesion_caja_id) || input.sesionCajaId;
  const issuedAt = s(payload.issued_at) || input.now;

  const lease: OfflineLease = {
    sesionCajaId,
    cajaId: s(payload.caja_id),
    agentId: s(payload.agent_id),
    pharmacyId: s(payload.pharmacy_id),
    serieFiscal: null,
    openedAt: issuedAt,
    expiresAt: s(payload.expires_at),
    maxOfflineHours:
      typeof payload.max_offline_hours === "number" ? payload.max_offline_hours : 0,
    signature: s(payload.signature),
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: issuedAt,
  };

  saveLease(driver, lease);
  setMeta(driver, PAYLOAD_KEY, JSON.stringify(payload));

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

/**
 * `true` solo si el turno tiene un permiso vigente, con firma valida y sin
 * vencer. Cualquier duda devuelve `false`: sin lease verificado no se vende
 * offline (A1, A4, H2).
 */
export function leaseAllowsOffline(
  driver: SqlDriver,
  nowIso: string,
  sesionCajaId?: string,
): boolean {
  const lease = loadLease(driver, sesionCajaId);

  if (lease === null || !isLeaseUsable(lease, nowIso)) return false;

  const pubkey = getMeta(driver, PUBKEY_KEY);
  const payload = getMeta(driver, PAYLOAD_KEY);

  if (!pubkey || !payload) return false;

  try {
    return verifyLeaseSignature(
      JSON.parse(payload) as Record<string, unknown>,
      pubkey,
    );
  } catch {
    return false;
  }
}
