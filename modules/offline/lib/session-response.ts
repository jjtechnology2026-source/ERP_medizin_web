// Forma de la sesion de caja en la terminal offline (S21 / casos A3, B9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El sidecar responde `/admin/sesiones/activa` desde el lease firmado. El POS ya
// tiene un parser con los nombres del backend (`id`, `caja_id`,
// `estado_apertura`, ...), asi que la respuesta local trae ESOS nombres y ademas
// los del lease (`sesionCajaId`, `cajaId`, ...). El parser acepta las dos formas:
// con solo camelCase la sesion resolvia `null` y no se podia vender tras reabrir
// la app sin internet.

import type { CashierSession } from "../../cash-register/types/cashier.types.ts";
import type { OfflineLease } from "./repos/lease.ts";

function normalizeApprovalStatus(status: string): CashierSession["approvalStatus"] {
  const s = status.toLowerCase();
  if (s === "pendiente" || s === "pending") return "pending";
  if (s === "aprobada" || s === "aprobado" || s === "approved") return "approved";
  if (s === "rechazada" || s === "rechazado" || s === "rejected") return "rejected";
  return "unknown";
}

/**
 * Id de la sesion abierta en la respuesta de `POST /admin/sesiones/apertura`.
 * El backend real envuelve en `{success,data:{id}}`; se acepta tambien la forma
 * plana por compatibilidad.
 */
export function sessionIdFromOpenResponse(data: unknown): string {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return "";
  const root = data as Record<string, unknown>;
  const payload =
    typeof root.data === "object" && root.data !== null && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  const sesion = payload.sesion;
  const anidada =
    typeof sesion === "object" && sesion !== null && !Array.isArray(sesion)
      ? (sesion as Record<string, unknown>)
      : null;
  const crudo =
    payload.id ??
    payload.sesion_caja_id ??
    anidada?.id ??
    (typeof payload.sesionCaja === "object" && payload.sesionCaja !== null
      ? (payload.sesionCaja as Record<string, unknown>).id
      : undefined);
  return typeof crudo === "string" ? crudo.trim() : "";
}

/**
 * Respuesta de sesion local: los campos del lease firmado y los nombres que lee
 * el parser existente del POS (`fetchActiveSession` / `parseSession`).
 */
export function localSessionResponse(lease: OfflineLease): Record<string, unknown> {
  const abierta = lease.status === "open";

  return {
    // Lease firmado (camelCase).
    sesionCajaId: lease.sesionCajaId,
    cajaId: lease.cajaId,
    agentId: lease.agentId,
    pharmacyId: lease.pharmacyId,
    serieFiscal: lease.serieFiscal,
    openedAt: lease.openedAt,
    expiresAt: lease.expiresAt,
    maxOfflineHours: lease.maxOfflineHours,
    signature: lease.signature,
    status: lease.status,
    saldoTeoricoApertura: lease.saldoTeoricoApertura,
    saldoTeoricoAperturaUsd: lease.saldoTeoricoAperturaUsd ?? 0,
    serverTimeSeen: lease.serverTimeSeen,

    // Nombres del backend que consume el parser del POS (snake_case).
    id: lease.sesionCajaId,
    caja_id: lease.cajaId,
    caja_nombre: lease.cajaId,
    pharmacy_id: lease.pharmacyId,
    monto_apertura_ves: lease.saldoTeoricoApertura,
    monto_apertura_usd: lease.saldoTeoricoAperturaUsd ?? 0,
    monto_teorico_ves: 0,
    monto_teorico_usd: 0,
    monto_cierre_fisico_ves: 0,
    monto_cierre_fisico_usd: 0,
    diferencia_ves: 0,
    diferencia_usd: 0,
    usuario_apertura_id: lease.agentId,
    fecha_apertura: lease.openedAt,
    estado: abierta ? "abierta" : lease.status,
    estado_apertura: abierta ? "aprobada" : "rechazada",

    // Nombres camelCase del POS (el parser tambien los acepta).
    approvalStatus: abierta ? "approved" : "rejected",
  };
}

/**
 * Traduce la respuesta de sesion (backend web o sidecar offline) al modelo del
 * POS. Acepta tanto los campos snake_case del backend como los camelCase del
 * lease local.
 */
export function parseCashierSession(
  raw: any,
  saldoTeorico?: any,
  saldoTeoricoUsd?: any,
): CashierSession {
  const approvalRaw =
    raw.estado_apertura ??
    raw.approvalStatus ??
    (raw.status === "open" ? "aprobada" : "");

  return {
    id: raw.id ?? raw._id ?? raw.sesionCajaId ?? raw.sesion_caja_id ?? "",
    cashBoxId: raw.caja_id ?? raw.cashBoxId ?? raw.cajaId ?? "",
    cashBoxName: raw.caja_nombre ?? raw.cashBoxName ?? "",
    pharmacyId: raw.pharmacy_id ?? raw.pharmacyId ?? "",
    openingAmountVes: Number(raw.monto_apertura_ves ?? raw.openingAmountVes ?? 0),
    openingAmountUsd: Number(raw.monto_apertura_usd ?? raw.openingAmountUsd ?? 0),
    theoreticalAmountVes: Number(
      saldoTeorico?.ves ?? raw.monto_teorico_ves ?? raw.theoreticalAmountVes ?? 0,
    ),
    theoreticalAmountUsd: Number(
      saldoTeorico?.usd ?? raw.monto_teorico_usd ?? raw.theoreticalAmountUsd ?? 0,
    ),
    saldoTeoricoUsd: saldoTeoricoUsd
      ? {
          efectivo_usd: Number(saldoTeoricoUsd.efectivo_usd ?? 0),
          divisa_electronica_usd: Number(saldoTeoricoUsd.divisa_electronica_usd ?? 0),
        }
      : undefined,
    closingPhysicalAmountVes: Number(
      raw.monto_cierre_fisico_ves ?? raw.closingPhysicalAmountVes ?? 0,
    ),
    closingPhysicalAmountUsd: Number(
      raw.monto_cierre_fisico_usd ?? raw.closingPhysicalAmountUsd ?? 0,
    ),
    differenceVes: Number(raw.diferencia_ves ?? raw.differenceVes ?? 0),
    differenceUsd: Number(raw.diferencia_usd ?? raw.differenceUsd ?? 0),
    openedByUserId: raw.usuario_apertura_id ?? raw.openedByUserId ?? raw.agentId ?? "",
    openedAt: raw.fecha_apertura ?? raw.openedAt ?? null,
    status: raw.estado ?? raw.status ?? "",
    approvalStatus: normalizeApprovalStatus(String(approvalRaw)),
  };
}
