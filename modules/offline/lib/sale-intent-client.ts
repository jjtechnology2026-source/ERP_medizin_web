// Cliente del WebView contra las rutas locales de la intencion de venta (S26 /
// casos B2 y D11 de `odd/tasks/pos-offline-desktop.md`).
//
// El POS anota la intencion ANTES de imprimir el ticket y la limpia cuando la
// venta se persiste o el cajero cancela. Todo pasa por el sidecar (`/api/offline`),
// que es el unico que habla con SQLite.
//
// S9/G1: en web `CAPABILITIES.offline` es false y este cliente no llama a nada.
// Un resultado `ok: true` sin datos es "no aplica en esta plataforma", no una
// escritura inventada.

import { CAPABILITIES } from "./platform.ts";
import {
  SALE_INTENT_CLEAR_PATH,
  SALE_INTENT_DISCARD_PATH,
  SALE_INTENT_LINK_PATH,
  SALE_INTENT_PATH,
} from "./gate.ts";

export const SALE_INTENT_REQUEST_URL = "/api/offline";

/** Lo minimo que se usa de `fetch`, para poder inyectarlo en pruebas. */
export type SaleIntentFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

const JSON_HEADERS = { "Content-Type": "application/json" };

function fetchPorDefecto(): SaleIntentFetch {
  return fetch as unknown as SaleIntentFetch;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

export interface SaleIntentCallResult {
  ok: boolean;
  /** Codigo explicito del sidecar (`DISK_FULL`, `LOCAL_DB_READ_ONLY`, ...). */
  code: string | null;
  /** Mensaje en espanol listo para mostrarle al cajero. */
  message: string | null;
  data: Record<string, unknown> | null;
}

async function llamar(
  url: string,
  data: Record<string, unknown>,
  fetchImpl: SaleIntentFetch,
): Promise<SaleIntentCallResult> {
  try {
    const respuesta = await fetchImpl(SALE_INTENT_REQUEST_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ url, method: "POST", data }),
    });

    const cuerpo = (await respuesta.json().catch(() => null)) as unknown;

    if (esRegistro(cuerpo) && cuerpo.success === true) {
      return {
        ok: true,
        code: null,
        message: typeof cuerpo.message === "string" ? cuerpo.message : null,
        data: esRegistro(cuerpo.data) ? cuerpo.data : null,
      };
    }

    if (esRegistro(cuerpo)) {
      return {
        ok: false,
        code: typeof cuerpo.code === "string" ? cuerpo.code : null,
        message: typeof cuerpo.message === "string" ? cuerpo.message : null,
        data: null,
      };
    }

    return {
      ok: false,
      code: null,
      message: "La terminal no pudo anotar la intención de venta en la base local: no se cobró ni se imprimió nada.",
      data: null,
    };
  } catch {
    return {
      ok: false,
      code: null,
      message: "La terminal no pudo anotar la intención de venta en la base local: no se cobró ni se imprimió nada.",
      data: null,
    };
  }
}

const NO_APLICA: SaleIntentCallResult = { ok: true, code: null, message: null, data: null };

/** Anota la intencion de venta antes de imprimir/cobrar (B2, D11). */
export function openSaleIntent(
  orderId: string,
  fetchImpl: SaleIntentFetch = fetchPorDefecto(),
): Promise<SaleIntentCallResult> {
  if (!CAPABILITIES.offline) return Promise.resolve(NO_APLICA);

  return llamar(SALE_INTENT_PATH, { orderId }, fetchImpl);
}

/** Limpia la intencion cuando la venta se guardo o el cajero cancelo. */
export function clearSaleIntent(
  orderId: string,
  fetchImpl: SaleIntentFetch = fetchPorDefecto(),
): Promise<SaleIntentCallResult> {
  if (!CAPABILITIES.offline) return Promise.resolve(NO_APLICA);

  return llamar(SALE_INTENT_CLEAR_PATH, { orderId }, fetchImpl);
}

/** Salida legal 1: enlaza el comprobante impreso con la venta ya guardada. */
export function linkSaleIntent(
  orderId: string,
  fetchImpl: SaleIntentFetch = fetchPorDefecto(),
): Promise<SaleIntentCallResult> {
  if (!CAPABILITIES.offline) return Promise.resolve(NO_APLICA);

  return llamar(SALE_INTENT_LINK_PATH, { orderId }, fetchImpl);
}

/** Salida legal 2: descarta el comprobante con un motivo auditable. */
export function discardSaleIntent(
  orderId: string,
  reason: string,
  fetchImpl: SaleIntentFetch = fetchPorDefecto(),
): Promise<SaleIntentCallResult> {
  if (!CAPABILITIES.offline) return Promise.resolve(NO_APLICA);

  return llamar(SALE_INTENT_DISCARD_PATH, { orderId, reason }, fetchImpl);
}
