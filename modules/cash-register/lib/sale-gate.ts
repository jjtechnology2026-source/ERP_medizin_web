// Traduce el rechazo del portero offline (sidecar) a una decisión de UI:
// confirmar venta sin stock o pedir el PIN del agente para reintentar la misma
// venta. El código y los flags vienen del cuerpo 409 del sidecar.

import { describeApiError } from "../../core/lib/error-message.ts";

export interface SaleGateInfo {
  code: string;
  message: string;
  requiresConfirmation: boolean;
  requiresSupervisorPin: boolean;
}

export function saleGateFromError(error: unknown): SaleGateInfo | null {
  const data =
    typeof error === "object" && error !== null
      ? (error as { response?: { data?: unknown } }).response?.data
      : undefined;

  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;

  const registro = data as Record<string, unknown>;
  const code = typeof registro.code === "string" ? registro.code.trim() : "";
  if (code === "") return null;

  const message =
    typeof registro.message === "string" && registro.message.trim() !== ""
      ? registro.message.trim()
      : describeApiError(error, code);

  return {
    code,
    message,
    requiresConfirmation: registro.requiresConfirmation === true,
    requiresSupervisorPin: registro.requiresSupervisorPin === true,
  };
}
