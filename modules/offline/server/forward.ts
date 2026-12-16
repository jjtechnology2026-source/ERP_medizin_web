// Salida HTTP del POS offline hacia el backend (S1, S2 / casos A8, A9, A10 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo SOLO server. El WebView nunca lo importa: en web la ruta offline
// responde 404 antes de tocar nada (G1) y el proxy de siempre sigue siendo el
// unico puerto del API (G4).
//
// LA DISTINCION QUE IMPORTA (§3): un 4xx/5xx del backend NO es "offline". Hay red,
// el backend contesto mal (o esta caido detras de un balanceador) y mentir con un
// "sin conexion" esconde el problema real: un 401 necesita refresh de token (A9) y
// un 502/503 es un backend caido, no una terminal sin red (A8). Por eso el
// resultado de `forward` distingue estado HTTP (`ok: true` con su status) de fallo
// de transporte (`ok: false` con `network` o `timeout`).
//
// TIMEOUT (30 s, paridad con el proxy web): una lectura lenta del backend
// (catalogo con `limit=200`, SearchOrders, reporte Z) tarda mas de 5 s y caia al
// cache local o se mostraba como "necesita internet". El proxy web
// (`app/api/proxy/route.ts`) usa 30 s; el sidecar responde igual. La SONDA de
// conectividad conserva un tiempo corto (5 s): el cajero esta cobrando y ahi si
// conviene saber rapido que no hay red.

import http from "node:http";
import https from "node:https";
import axios from "axios";

/** Timeout de un reenvio normal: paridad con el proxy web (30 s). */
export const FORWARD_TIMEOUT_MS = 30_000;

/** Timeout corto de las sondas de conectividad y del portero de salidas. */
export const PROBE_TIMEOUT_MS = 5_000;

/** Redirecciones que sigue el forwarder: el mismo default de axios que el proxy web. */
export const FORWARD_MAX_REDIRECTS = 5;

export interface ForwardRequest {
  /** Path del API (`/admin/...`), tal como lo manda el cliente. */
  url: string;
  method: string;
  /** Cuerpo para el backend. Para GET se manda igual: el API lo espera asi. */
  data?: unknown;
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export type ForwardResult =
  | { ok: true; status: number; body: unknown; retryAfterMs?: number }
  | { ok: false; reason: "network" | "timeout"; message: string };

export interface Forwarder {
  forward(req: ForwardRequest): Promise<ForwardResult>;
}

// Keep-alive: el sidecar atiende la caja todo el turno contra el mismo host. Un
// handshake TLS por request se nota en la venta.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });

/** Codigos con los que axios/node avisan que se acabo el tiempo, no que se cayo la red. */
const TIMEOUT_CODES: readonly string[] = ["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"];

/**
 * Forwarder real contra el backend.
 *
 * `baseUrl` es `NEXT_PUBLIC_API_URL`, la misma que usa el proxy web: un solo
 * destino por plataforma.
 */
export function createAxiosForwarder(
  baseUrl: string,
  options: { timeoutMs?: number } = {},
): Forwarder {
  const base = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : "";

  if (base === "") {
    throw new Error(
      "createAxiosForwarder necesita la URL del API (NEXT_PUBLIC_API_URL): sin destino no hay a donde reenviar",
    );
  }

  const timeout = normalizeTimeout(options.timeoutMs);

  return {
    async forward(req: ForwardRequest): Promise<ForwardResult> {
      try {
        const response = await axios({
          url: `${base}${req.url}`,
          method: req.method || "GET",
          headers: {
            "Content-Type": "application/json",
            ...(req.headers ?? {}),
          },
          // GET con body: el API del ERP lo espera asi (mismo criterio que el proxy).
          data: req.data,
          params: req.params,
          // Un 4xx/5xx es una RESPUESTA, no un fallo de red (§3).
          validateStatus: () => true,
          timeout,
          httpAgent,
          httpsAgent,
          maxRedirects: FORWARD_MAX_REDIRECTS,
        });

        const retryAfterMs = parseRetryAfterMs(
          response.headers?.["retry-after"] ?? response.headers?.["Retry-After"],
        );
        return {
          ok: true,
          status: response.status,
          body: response.data,
          ...(retryAfterMs === null ? {} : { retryAfterMs }),
        };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const reason = typeof code === "string" && TIMEOUT_CODES.includes(code) ? "timeout" : "network";

        return {
          ok: false,
          reason,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

/** `Retry-After` de una respuesta 429/503 a milisegundos (segundos o fecha HTTP). */
export function parseRetryAfterMs(value: unknown): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const texto = typeof raw === "string" ? raw.trim() : "";
  if (texto === "") return null;
  const segundos = Number(texto);
  if (Number.isFinite(segundos) && segundos >= 0) return Math.round(segundos * 1000);
  const fecha = Date.parse(texto);
  if (!Number.isNaN(fecha)) return Math.max(0, fecha - Date.now());
  return null;
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined) {
    return FORWARD_TIMEOUT_MS;
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`timeoutMs tiene que ser un numero positivo, llego ${value}`);
  }

  return value;
}
