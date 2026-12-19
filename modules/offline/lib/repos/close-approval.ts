// Estado local de una aprobación de cierre pendiente (C7).
//
// El backend acepta el cierre y lo deja pendiente de aprobación del supervisor.
// Este estado vive en meta para sobrevivir a un reinicio y que la UI pueda
// mostrar que el turno está cerrado pero esperando aprobación.

import type { SqlDriver } from "../db/driver.ts";
import { getMeta, setMeta } from "./meta.ts";
import type { PendingCloseApproval } from "../close-approval.ts";

export const CLOSE_APPROVAL_META_KEY = "cierre_aprobacion";

export interface MarkCloseApprovalInput {
  sesionCajaId: string;
  at: string;
  lastError?: string | null;
}

export function markCloseApprovalPending(
  driver: SqlDriver,
  input: MarkCloseApprovalInput,
): PendingCloseApproval {
  const sesionCajaId = typeof input.sesionCajaId === "string" ? input.sesionCajaId.trim() : "";
  if (sesionCajaId === "") {
    throw new Error("markCloseApprovalPending necesita la sesion de caja");
  }
  const startedAt = canonical(input.at);
  const lastError =
    typeof input.lastError === "string" && input.lastError.trim() !== ""
      ? input.lastError.trim()
      : null;
  const pendiente: PendingCloseApproval = { sesionCajaId, startedAt, lastError };
  setMeta(driver, CLOSE_APPROVAL_META_KEY, JSON.stringify(pendiente));
  return pendiente;
}

export function loadCloseApprovalPending(driver: SqlDriver): PendingCloseApproval | null {
  const raw = getMeta(driver, CLOSE_APPROVAL_META_KEY);
  if (raw === null || raw.trim() === "") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      "meta.cierre_aprobacion corrupto: " + JSON.stringify(raw) + ". La base necesita restauracion desde respaldo.",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("meta.cierre_aprobacion corrupto: " + JSON.stringify(raw));
  }
  const registro = parsed as Record<string, unknown>;
  const sesionCajaId =
    typeof registro.sesionCajaId === "string" ? registro.sesionCajaId.trim() : "";
  const startedAt = typeof registro.startedAt === "string" ? registro.startedAt : "";
  if (sesionCajaId === "" || Number.isNaN(Date.parse(startedAt))) {
    throw new Error("meta.cierre_aprobacion corrupto: " + JSON.stringify(raw));
  }
  const lastError =
    typeof registro.lastError === "string" && registro.lastError.trim() !== ""
      ? registro.lastError
      : null;
  return { sesionCajaId, startedAt: canonical(startedAt), lastError };
}

export function clearCloseApprovalPending(driver: SqlDriver): void {
  driver.run("DELETE FROM meta WHERE key = ?", [CLOSE_APPROVAL_META_KEY]);
}

function canonical(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error("fecha invalida de la aprobacion de cierre pendiente: " + JSON.stringify(value));
  }
  return new Date(parsed).toISOString();
}
