// C7: el cierre aceptado por el backend queda pendiente de aprobación del
// supervisor. El POS lo modela localmente para mostrarlo y refrescarlo al
// volver la red, sin confundirlo con el cierre cuyo envío no confirmó (C2).

export const CLOSE_APPROVAL_PENDING_CODE = "CIERRE_APROBACION_PENDIENTE";

export const CLOSE_APPROVAL_PENDING_MESSAGE =
  "El cierre se envió y quedó pendiente de aprobación del supervisor. No se puede vender en esta terminal hasta que se apruebe; se actualiza solo al volver la conexión.";

export type CloseApprovalStatus = "pending" | "approved" | "rejected";

export interface PendingCloseApproval {
  sesionCajaId: string;
  /** ISO-8601 de cuando se registró el cierre aceptado pendiente de aprobación. */
  startedAt: string;
  lastError: string | null;
}

function normalizar(valor: string): string {
  return valor
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function estadoDesdeValor(valor: unknown): CloseApprovalStatus | null {
  if (typeof valor !== "string") return null;
  const normal = normalizar(valor);
  if (normal === "pendiente" || normal === "pending") return "pending";
  if (normal === "aprobada" || normal === "aprobado" || normal === "approved") return "approved";
  if (normal === "rechazada" || normal === "rechazado" || normal === "rejected") return "rejected";
  return null;
}

/**
 * Busca recursivamente estado_cierre/estadoCierre en la respuesta del backend.
 * Acepta la forma plana y los sobres ApiResponse (data.sesion_cerrada / data.sesion).
 */
export function closeApprovalStatus(body: unknown, depth = 0): CloseApprovalStatus | null {
  if (depth > 8 || body === null || typeof body !== "object") return null;

  if (Array.isArray(body)) {
    for (const item of body) {
      const encontrado = closeApprovalStatus(item, depth + 1);
      if (encontrado !== null) return encontrado;
    }
    return null;
  }

  const registro = body as Record<string, unknown>;
  for (const clave of ["estado_cierre", "estadoCierre", "estado_aprobacion_cierre", "estadoAprobacionCierre"]) {
    const encontrado = estadoDesdeValor(registro[clave]);
    if (encontrado !== null) return encontrado;
  }

  for (const valor of Object.values(registro)) {
    const encontrado = closeApprovalStatus(valor, depth + 1);
    if (encontrado !== null) return encontrado;
  }

  return null;
}

/**
 * Un cierre 2xx del backend queda pendiente de aprobación salvo que la
 * respuesta diga explícitamente que ya fue aprobado o rechazado.
 */
export function closeResponseIsPendingApproval(body: unknown): boolean {
  const estado = closeApprovalStatus(body);
  return estado === null || estado === "pending";
}

export function closeApprovalResolved(body: unknown): boolean {
  const estado = closeApprovalStatus(body);
  return estado === "approved" || estado === "rejected";
}
