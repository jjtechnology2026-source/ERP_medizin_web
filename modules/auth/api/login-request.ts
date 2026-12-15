// Pedido de login con el puerto offline-aware (casos A1 y A2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El login es una mutacion mas del POS: tiene que salir por el mismo puerto que
// el resto del cliente (`proxyBaseUrl`), es decir `/api/proxy` en la web y
// `/api/offline` en escritorio. Con la base hardcodeada, en escritorio el login
// se saltaba el sidecar (que es quien conoce la URL del API que exporta el shell
// y quien responde `NEEDS_INTERNET` cuando no hay red).
//
// Se deja como funcion pura para probar el mapeo sin axios ni navegador: en web
// el request queda byte-identico al de siempre.

import { proxyBaseUrl } from "../../offline/lib/gate.ts";

/** Path del backend que emite la sesion del agente. */
export const LOGIN_AGENT_URL = "/login_agent";

export interface LoginCredentials {
  username: string;
  password: string;
}

export interface LoginRequestBody {
  url: string;
  method: "POST";
  data: { user: string; password: string; lastLogin: string };
}

export interface LoginRequest {
  baseUrl: "/api/proxy" | "/api/offline";
  body: LoginRequestBody;
}

export function loginRequest(
  capabilities: { offline: boolean },
  credentials: LoginCredentials,
  lastLogin: string,
): LoginRequest {
  return {
    baseUrl: proxyBaseUrl(capabilities),
    body: {
      url: LOGIN_AGENT_URL,
      method: "POST",
      data: {
        user: credentials.username,
        password: credentials.password,
        lastLogin,
      },
    },
  };
}
