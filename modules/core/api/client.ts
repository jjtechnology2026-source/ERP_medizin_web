import axios from "axios";
import { signOut, getSession, signIn } from "next-auth/react";
import {
  refreshOnce,
  reloadSession,
  resolveToken,
  type SessionData,
} from "@/modules/core/lib/session-token";
import { requiereNuevoLogin } from "@/modules/core/api/session-scope";
import { proxyBaseUrl } from "@/modules/offline/lib/gate.ts";
import { emitOffline, offlineEventFor } from "@/modules/offline/lib/offline-events.ts";
import { CAPABILITIES } from "@/modules/offline/lib/platform.ts";

const cleanToken = (t: string | undefined) =>
  t ? t.replace(/\s/g, "").replace(/[\x00-\x1F\x7F]/g, "") : "";

/**
 * Lectura real de sesión (round trip a `/api/auth/session`). Sólo la usan
 * `resolveToken` en arranque en frío y `reloadSession` después de un refresh;
 * en régimen normal no se ejecuta y el request no paga sesión.
 */
const fetchSession = async (): Promise<SessionData> =>
  (await getSession()) as SessionData;

const api = axios.create({ baseURL: "/api/proxy" });

api.interceptors.request.use(async (config) => {
  if ((config as any).skipAuthInterceptor) return config;

  // Sin red por request: sale del snapshot que mantiene el provider
  // (ver modules/core/lib/session-token.ts).
  const session = await resolveToken(fetchSession);

  if (session?.error === "RefreshAccessTokenError") {
    signOut({ callbackUrl: "/" });
    return config;
  }

  const token = session?.accessToken;
  if (token) config.headers.Authorization = `Bearer ${cleanToken(token)}`;

  // ponytail: convert every request to POST /api/proxy with body
  // avoids the broken catch-all [...path] route under Turbopack
  if (!(config as any).skipProxyInterceptor) {
    const originalUrl = config.url || "";
    const originalMethod = (config.method || "get").toUpperCase();
    const originalData = config.data;
    const originalParams = config.params;

    const body: Record<string, any> = {
      url: originalUrl,
      method: originalMethod,
    };
    if (originalData !== undefined && originalData !== null) {
      body.data = originalData;
    }
    if (originalParams !== undefined && originalParams !== null) {
      body.params = originalParams;
    }

    config.baseURL = "";
    config.url = proxyBaseUrl(CAPABILITIES);
    config.method = "post";
    config.data = body;
    config.params = {};
    (config as any).skipProxyInterceptor = true;
  }

  return config;
}, (err) => Promise.reject(err));

api.interceptors.response.use(
  (res) => {
    // S2/S9: la respuesta del sidecar se convierte en evento de UI (aviso de
    // "guardada local"). En web no hay nada que leer y no se emite nada (G1).
    notifyOfflineEvent(res.config, res.data);

    // Auditoría automática en segundo plano (fire-and-forget).
    // Si la respuesta es del camino offline (`offline: true`: la operacion se
    // resolvio local o exige internet), no hay conectividad con el backend: la
    // auditoria se omite en vez de disparar otro POST condenado a 503.
    try {
      const isProxy = (res.config as any).skipProxyInterceptor;
      const respuestaOffline =
        typeof res.data === "object" && res.data !== null && (res.data as any).offline === true;
      if (isProxy && res.config.data && !respuestaOffline) {
        const parsedBody =
          typeof res.config.data === "string"
            ? JSON.parse(res.config.data)
            : res.config.data;
            
        const originalMethod = (parsedBody.method || "GET").toUpperCase();
        const originalUrl = parsedBody.url || "";
        const originalData = parsedBody.data;

        if (["POST", "PUT", "PATCH", "DELETE"].includes(originalMethod)) {
          let action = "UPDATE";
          if (originalMethod === "POST") action = "CREATE";
          if (originalMethod === "DELETE") action = "DELETE";

          // Evitar bucle infinito de logs
          if (!originalUrl.includes("/admin/audit/logs")) {
            // Extraer nombre aproximado de la entidad (ej: /admin/products -> products)
            const parts = originalUrl.split("?")[0].split("/").filter(Boolean);
            const entityName = parts.length > 0 ? parts.join("/") : "system";

            // Normalizar a objeto puro (Map en backend)
            const normalize = (d: any) => {
              if (d === null || d === undefined) return null;
              if (Array.isArray(d)) return { items: d };
              if (typeof d !== "object") return { value: d };
              return d;
            };

            const normData = normalize(originalData);

            // Usamos api.post para heredar automáticamente los headers y el token de sesión,
            // dejándolo en segundo plano sin await.
            api.post("/admin/audit/logs", {
              action,
              entity_name: entityName,
              entity_id: "system:auto",
              origen: "WEB",
              new_values: action === "DELETE" ? null : (normData ?? null),
              old_values: action === "CREATE" ? null : (action === "DELETE" ? (normData ?? {}) : {}),
            }).catch((e) => {
               console.error(
                 "[Audit Error Background]",
                 e?.response?.data ? JSON.stringify(e.response.data, null, 2) : e.message
               );
            });
          }
        }
      }
    } catch (e) {
      // Ignorar errores del log para no detener el flujo principal
    }

    return res;
  },
  async (err) => {
    const req = err.config;
    const status = err.response?.status;

    // Las respuestas que exigen internet (NEEDS_INTERNET) y la falta de turno
    // (NO_SESSION) viajan como error HTTP, asi que se leen aca tambien: si no, el
    // cajero nunca veria el aviso que explica por que no se hizo la operacion.
    notifyOfflineEvent(req, err.response?.data);

    if ((req as any).skipAuthInterceptor) return Promise.reject(err);

    // Un 403 por falta de alcance de farmacia no lo arregla ningún refresh: el
    // claim viaja en el refresh token viejo. Reintentar sólo repite el error en
    // ráfaga (medido: 6 requests en 5 s; 1.128 en un día). Con sesión nueva el
    // backend emite el claim desde la base.
    if (requiereNuevoLogin(err)) {
      signOut({ callbackUrl: "/login" });
      return Promise.reject(err);
    }

    const isAuthError = [401, 402, 403].includes(status);

    if (isAuthError && !req._retry) {
      req._retry = true;
      const session = await resolveToken(fetchSession);

      if (session?.refreshToken && !session?.error) {
        // Un solo refresh para todos los 401 concurrentes.
        await refreshOnce(async () => {
          const timeout = new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error("Refresh timeout")), 10_000)
          );
          try {
            const result = await Promise.race([
              signIn("credentials", {
                isRefresh: "true",
                refreshToken: session.refreshToken,
                userData: JSON.stringify(session.user),
                redirect: false,
              }),
              timeout,
            ]);
            if (result?.error) throw new Error(result.error);
          } catch (e) {
            console.error("[Auth] Token refresh failed:", e);
          }
        });

        // El snapshot se actualiza ANTES de reintentar: al reintentar, el
        // interceptor de request repone `Authorization` desde el snapshot, así
        // que un token viejo acá es un 401 en bucle.
        const refreshed = await reloadSession(fetchSession);
        if (refreshed?.accessToken) {
          req.headers.Authorization = `Bearer ${cleanToken(refreshed.accessToken)}`;
          return api(req);
        }
      }
      signOut({ callbackUrl: "/" });
    }
    return Promise.reject(err);
  }
);

export default api;

/**
 * Publica el evento offline de una respuesta, si esa respuesta lo tiene.
 *
 * REGLAS: en web no hace nada (`CAPABILITIES.offline` es false, G1) y NUNCA lanza,
 * porque corre dentro del interceptor de una venta ya cobrada: un fallo del aviso no
 * puede romper el cobro. La traduccion y la guarda de plataforma son puras
 * (`offlineEventFor`); aca solo se resuelve la URL original, que el interceptor de
 * request guardo dentro del body que manda al proxy.
 */
function notifyOfflineEvent(config: any, payload: unknown): void {
  try {
    const body = config?.data;
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const url = typeof parsed?.url === "string" ? parsed.url : String(config?.url ?? "");
    const event = offlineEventFor(CAPABILITIES, payload, url);

    if (event !== null) emitOffline(event);
  } catch {
    // El aviso es de la UI, no de la venta: aca no se rompe nada.
  }
}
