// Pedido de la tasa de cambio con el puerto offline-aware (S23/D1).
//
// En web el request queda identico al de siempre (`/api/proxy` + `/Rate`). En
// escritorio va por `/api/offline`, que cuando no hay red resuelve la tasa
// congelada del turno (`localHandlerFor("/Rate")`). Se deja como funcion pura
// para probar el mapeo sin axios ni navegador.

import { proxyBaseUrl } from "../../offline/lib/gate.ts";

/** Mismo path que espera el backend y que el gate normaliza a `/rate`. */
export const RATE_URL = "/Rate";

export interface RateRequest {
  baseUrl: "/api/proxy" | "/api/offline";
  url: string;
  method: "GET";
  data: { Moneda: string; Fechavalor: string };
}

export function rateRequest(capabilities: { offline: boolean }, date: string): RateRequest {
  return {
    baseUrl: proxyBaseUrl(capabilities),
    url: RATE_URL,
    method: "GET",
    data: { Moneda: "USD", Fechavalor: date },
  };
}
