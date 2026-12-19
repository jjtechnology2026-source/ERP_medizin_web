// Transporte HTTP real del POS offline (S2, S11, S15 / casos A6, A8, C2, C9, E2
// de `odd/tasks/pos-offline-desktop.md`).
//
// Implementa el `SyncTransport` que el motor de sync espera: `push` manda la
// operacion al backend y `confirm` averigua el estado REAL. REGLA DE §7.3: un 200
// del push NO es una venta aplicada; en `order.created` el confirm consulta
// `/admin/Orders/por-cliente/{client_order_id}` y traduce el `saleStatus`.
//
// Clasificacion de fallos (§3):
// - red caida / timeout -> `network` (el motor corta el ciclo y reintenta luego),
// - 400/403/409 u otro 4xx definitivo -> `rejected` (va a la bandeja),
// - 408/429/5xx -> `server` (transitorio, se reintenta con backoff).
//
// El transporte NUNCA lanza: cualquier excepcion inesperada se convierte en un
// fallo de red (push) o en `pending` (confirm) para no quemar una venta cobrada.

import type {
  ConfirmResult,
  PushResult,
  SyncTransport,
} from "../lib/sync/engine.ts";
import type { OutboxItem } from "../lib/outbox/engine.ts";
import type { Forwarder, ForwardRequest, ForwardResult } from "./forward.ts";
import { closeAlreadyClosed } from "./close-pending.ts";

export interface TransportAuth {
  headers(): Promise<Record<string, string>> | Record<string, string>;
}

export interface HttpTransportOptions {
  farmaciaId?: string;
  sesionCajaId?: string;
}

export function createHttpTransport(
  forwarder: Forwarder,
  auth: TransportAuth,
  options: HttpTransportOptions = {},
): SyncTransport {
  const farmaciaId = normalizarOpcion(options.farmaciaId);
  const sesionCajaId = normalizarOpcion(options.sesionCajaId);

  async function cabeceras(): Promise<Record<string, string>> {
    const extra = await auth.headers();
    return {
      "Content-Type": "application/json",
      ...(extra ?? {}),
    };
  }

  async function enviar(req: Omit<ForwardRequest, "headers">): Promise<ForwardResult> {
    try {
      return await forwarder.forward({ ...req, headers: await cabeceras() });
    } catch (error) {
      return { ok: false, reason: "network", message: mensajeDe(error) };
    }
  }

  async function pushOrder(item: OutboxItem): Promise<PushResult> {
    const payload = esRegistro(item.payload) ? item.payload : {};
    const orden = esRegistro(payload.order)
      ? payload.order
      : esRegistro(payload)
        ? payload
        : {};

    const sesion =
      sesionCajaId ||
      texto(payload.sesionCajaId) ||
      texto(payload.sesion_caja_id) ||
      texto(orden.sesion_caja_id) ||
      "";

    const url =
      sesion === ""
        ? "/admin/Orders/insertorder"
        : `/admin/Orders/insertorder?sesion_caja_id=${encodeURIComponent(sesion)}`;

    const cuerpo = [
      {
        ...orden,
        clientOrderId: item.entityId,
        offlineSync: true,
      },
    ];

    return clasificarPush(await enviar({ url, method: "POST", data: cuerpo }));
  }

  async function pushZ(item: OutboxItem): Promise<PushResult> {
    const payload = esRegistro(item.payload) ? item.payload : {};
    const farmacia = farmaciaId || texto(payload.farmaciaId) || texto(payload.farmacia_id) || "";

    if (farmacia === "") {
      return rechazado(400, "z.report necesita el id de la farmacia");
    }

    const registro = esRegistro(payload.registro) ? payload.registro : null;

    if (registro === null) {
      return rechazado(400, "z.report necesita el cuerpo del registro");
    }

    const base = `/admin/farmacias/${encodeURIComponent(farmacia)}/z-reports`;
    const captura = esRegistro(payload.capturaMaquina) ? payload.capturaMaquina : null;

    // §10: la captura de la maquina va PRIMERO. Si falla, no se registra el Z:
    // registrarlo sin la lectura perderia lo unico que el backend guarda verbatim.
    if (captura !== null) {
      const resultadoCaptura = clasificarPush(
        await enviar({ url: `${base}/captura-maquina`, method: "POST", data: captura }),
      );

      if (!resultadoCaptura.ok) {
        return resultadoCaptura;
      }
    }

    return clasificarPush(await enviar({ url: base, method: "POST", data: registro }));
  }

  async function confirmOrder(item: OutboxItem): Promise<ConfirmResult> {
    const url = `/admin/Orders/por-cliente/${encodeURIComponent(item.entityId)}`;
    const res = await enviar({ url, method: "GET" });

    if (!res.ok) {
      // No se pudo confirmar el estado real: se reintenta, nunca se marca applied.
      return { status: "pending", detail: res.message };
    }

    if (res.status === 401) {
      // A9: sesion vencida al confirmar: no es un rechazo de la venta.
      return { status: "pending", detail: "HTTP 401 al confirmar la orden" };
    }

    if (res.status === 404) {
      return { status: "conflict", detail: "la orden no existe en el backend" };
    }

    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      return { status: "pending", detail: `HTTP ${res.status} al confirmar la orden` };
    }

    if (res.status < 200 || res.status >= 300) {
      return { status: "conflict", detail: `HTTP ${res.status} al confirmar la orden` };
    }

    if (!esRegistro(res.body)) {
      // 200 vacio, HTML de un portal cautivo o JSON truncado: el estado real no
      // se sabe. Se reintenta, nunca se marca la venta en conflicto.
      return { status: "pending", detail: "respuesta de confirmacion ilegible" };
    }

    const raiz = res.body;
    const cuerpo = esRegistro(raiz.data) && typeof raiz.saleStatus !== "string" ? raiz.data : raiz;
    const saleStatus = typeof cuerpo.saleStatus === "string" ? cuerpo.saleStatus : "";
    const reasonCode = typeof cuerpo.reasonCode === "string" ? cuerpo.reasonCode : undefined;
    const negativeStock = cuerpo.negativeStock === true || cuerpo.negative_stock === true;

    if (saleStatus.trim() === "") {
      return { status: "pending", detail: "la confirmacion no trajo saleStatus" };
    }

    if (saleStatus === "Pending") {
      return { status: "pending", detail: "el backend todavia esta procesando la orden" };
    }

    if (saleStatus === "Completed") {
      return { status: "applied", negativeStock };
    }

    if (saleStatus === "PipelineFailed" && reasonCode === "rejected_no_stock") {
      // S11/E2: la venta se aplico con stock negativo auditado. Incidente, no
      // conflicto de bandeja.
      return {
        status: "rejected_no_stock",
        detail: "stock negativo auditado en el servidor",
        negativeStock: true,
      };
    }

    return {
      status: "conflict",
      detail:
        reasonCode === undefined
          ? `estado de orden no reconocido: ${saleStatus || "sin saleStatus"}`
          : `fallo de pipeline: ${reasonCode}`,
    };
  }

  return {
    async push(item: OutboxItem): Promise<PushResult> {
      try {
        switch (item.kind) {
          case "order.created":
            return await pushOrder(item);
          case "transaccion":
            return clasificarPush(
              await enviar({ url: "/admin/transacciones", method: "POST", data: item.payload }),
            );
          case "arqueo":
            return clasificarPush(
              await enviar({ url: "/admin/arqueos", method: "POST", data: item.payload }),
            );
          case "cierre": {
            const res = await enviar({
              url: "/admin/sesiones/cierre",
              method: "POST",
              data: item.payload,
            });
            if (closeAlreadyClosed(res)) {
              return { ok: true, status: 200, response: res.ok ? res.body : null };
            }
            return clasificarPush(res);
          }
          case "z.report":
            return await pushZ(item);
          default:
            return rechazado(400, `tipo de operacion desconocido: ${String(item.kind)}`);
        }
      } catch (error) {
        return { ok: false, errorKind: "network", message: mensajeDe(error) };
      }
    },

    async confirm(item: OutboxItem, push: PushResult): Promise<ConfirmResult> {
      try {
        if (item.kind === "order.created") {
          return await confirmOrder(item);
        }

        if (push.ok) {
          if (item.kind === "cierre") {
            const { closeResponseIsPendingApproval } = await import(
              "../lib/close-approval.ts"
            );
            return {
              status: "applied",
              closeApprovalPending: closeResponseIsPendingApproval(push.response),
            };
          }
          return { status: "applied" };
        }

        if (
          push.errorKind === "network" ||
          push.errorKind === "server" ||
          push.errorKind === "auth"
        ) {
          return { status: "pending", detail: push.message ?? "push no confirmado" };
        }

        return { status: "conflict", detail: push.message ?? "push rechazado" };
      } catch (error) {
        return { status: "pending", detail: mensajeDe(error) };
      }
    },
  };
}

function clasificarPush(res: ForwardResult): PushResult {
  if (!res.ok) {
    return { ok: false, errorKind: "network", message: res.message };
  }

  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status, response: res.body };
  }

  const errorKind: PushResult["errorKind"] =
    res.status === 401
      ? "auth"
      : res.status === 408 || res.status === 429 || (res.status >= 500 && res.status <= 599)
        ? "server"
        : "rejected";

  return {
    ok: false,
    status: res.status,
    errorKind,
    message: mensajeDeRespuesta(res.body),
    ...(typeof res.retryAfterMs === "number" ? { retryAfterMs: res.retryAfterMs } : {}),
  };
}

function rechazado(status: number, message: string): PushResult {
  return { ok: false, status, errorKind: "rejected", message };
}

function mensajeDeRespuesta(body: unknown): string {
  if (typeof body === "string" && body.trim() !== "") {
    return body;
  }

  if (esRegistro(body)) {
    const message = body.message ?? body.error;
    if (typeof message === "string" && message.trim() !== "") {
      return message;
    }
  }

  return "el backend rechazo la operacion";
}

function esRegistro(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function texto(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizarOpcion(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function mensajeDe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
