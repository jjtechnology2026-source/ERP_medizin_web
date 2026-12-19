// Decision de la respuesta del backend en la ruta `/api/offline` (S25/A8 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Con red, un 401/403/409 del backend es una respuesta REAL del dominio y se
// propaga tal cual (A9 y los conflictos de caja/venta). Un 502/503/504 es un
// backend caido detras del balanceador: el cajero cobro igual, asi que las
// escrituras que la cola local sabe guardar se degradan a local (§3: "hay red
// pero esta caido: la venta se encola igual").
//
// La degradacion es SOLO para las escrituras encoladas (las mismas que guarda
// `modules/offline/server/dispatch.ts`). Las lecturas y el cierre (que exige
// internet, S4) conservan la respuesta del backend; el cierre no tiene handler
// local, asi que no aplica degradar.

import { localHandlerFor } from "../lib/gate.ts";
import type { ForwardResult } from "./forward.ts";

/** Estados de indisponibilidad del backend que degradan una escritura (A8). */
export const DEGRADED_BACKEND_STATUSES: readonly number[] = [502, 503, 504];

/** Tipos de operacion que la cola local persiste y puede encolar sin red. */
const QUEUED_WRITE_KINDS: ReadonlySet<string> = new Set([
  "order.created",
  "transaccion",
  "arqueo",
  "z.report",
  "z.captura",
]);

export type BackendResolution =
  | { action: "local" }
  | { action: "response"; status: number; body: unknown };

/** true si un status de backend debe seguir el camino local para esta escritura. */
export function degradesToLocal(status: number, path: string): boolean {
  if (!DEGRADED_BACKEND_STATUSES.includes(status)) {
    return false;
  }

  const handler = localHandlerFor(path);

  return handler !== null && handler.write === true && QUEUED_WRITE_KINDS.has(handler.kind);
}

/**
 * Traduce el resultado del forwarder a lo que hace la ruta: propagar la respuesta
 * del backend o seguir con el guardado local (red caida o backend 502/503/504 en
 * una escritura encolada).
 */
export function resolveBackendResult(path: string, respuesta: ForwardResult): BackendResolution {
  if (!respuesta.ok) {
    return { action: "local" };
  }

  if (degradesToLocal(respuesta.status, path)) {
    return { action: "local" };
  }

  return { action: "response", status: respuesta.status, body: respuesta.body };
}
