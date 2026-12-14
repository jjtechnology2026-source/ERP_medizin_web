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
// TIMEOUT CORTO (5 s): el cajero esta cobrando. Esperar 30 s (como el proxy web)
// para descubrir que no hay red es inaceptable en una caja; el POS prefiere saberlo
// en 5 s y seguir local.

import http from "node:http";
import https from "node:https";
import axios from "axios";

/** §3: sonda y venta con timeout corto. */
export const FORWARD_TIMEOUT_MS = 5_000;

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
  | { ok: true; status: number; body: unknown }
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
          maxRedirects: 0,
        });

        return { ok: true, status: response.status, body: response.data };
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

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined) {
    return FORWARD_TIMEOUT_MS;
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`timeoutMs tiene que ser un numero positivo, llego ${value}`);
  }

  return value;
}
