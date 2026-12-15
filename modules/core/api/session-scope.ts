/**
 * Detección del 403 que pide volver a iniciar sesión.
 *
 * Contexto real (medido en producción, 11/12): un `agent` cuyo token se emitió
 * antes de que existiera el claim de farmacia recibe 403 en TODOS los endpoints
 * con alcance —notas de crédito, facturas, sesiones— con el mensaje
 * "Su sesión no tiene alcance de farmacia asignado; vuelva a iniciar sesión".
 *
 * Un refresh NO lo arregla: `/auth/refresh-token` re-firma los claims del refresh
 * token viejo, así que la farmacia sigue vacía para siempre. El interceptor
 * reintentaba igual, y por eso el mismo 403 se repetía en ráfaga (6 requests en
 * 5 segundos en notas de crédito; 1.128 en un día en cuentas bancarias).
 *
 * La única salida es un login nuevo: ahí el backend emite el claim desde la base.
 */
export function requiereNuevoLogin(error: unknown): boolean {
  const respuesta = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (!respuesta || respuesta.status !== 403) return false;

  const datos = respuesta.data as Record<string, unknown> | string | undefined;
  const mensaje =
    typeof datos === "string"
      ? datos
      : typeof datos?.message === "string"
        ? datos.message
        : typeof datos?.error === "string"
          ? datos.error
          : "";

  return /alcance de farmacia/i.test(mensaje) || /vuelva a iniciar sesi[oó]n/i.test(mensaje);
}
