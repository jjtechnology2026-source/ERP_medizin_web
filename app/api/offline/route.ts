// Ruta del transporte offline del POS de escritorio (S1, S2, S9 / casos A1, A8,
// A9, G1, G4 de `odd/tasks/pos-offline-desktop.md`).
//
// POR QUE EXISTE Y POR QUE NO ES EL PROXY: `app/api/proxy/route.ts` es el unico
// puerto del API de la web en produccion y no se toca. El escritorio tiene el
// mismo cliente (`modules/core/api/client.ts`) apuntando a `/api/offline` cuando
// la capacidad esta activa, y esta ruta decide: backend, SQLite local o cola.
//
// En la web esta ruta responde 404 ANTES de mirar nada: `CAPABILITIES.offline` es
// false (lo decide el build, no el WebView) y el proxy sigue siendo el unico
// camino (G1, G3).
//
// Nada del lado servidor offline se importa en el arranque de la web: los modulos
// de `modules/offline/server` entran con `import()` dinamico recien despues de la
// guarda, asi que el bundle web no carga SQLite (G4).
//
// Lo que NO hace: tratar un 4xx del backend como "sin conexion" (§3). Un 401/403
// necesita refresh de token o permisos (A9) y un 409 es una respuesta real; se
// propagan tal cual. Un 502/503/504 en una escritura encolada si degrada a local
// (A8/S25: hay red pero el backend esta caido, la venta se encola igual); las
// lecturas y el cierre conservan la respuesta del backend.

import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

import {
  decideRoute,
  COUNT_PATH,
  FISCAL_RESERVA_PATH,
  LEASE_PATH,
  LOCAL_STATUS_PATH,
  SALE_INTENT_CLEAR_PATH,
  SALE_INTENT_DISCARD_PATH,
  SALE_INTENT_LINK_PATH,
  SALE_INTENT_PATH,
  SYNC_PATH,
  TRAY_COMPLETE_PATH,
  TRAY_REFUND_PATH,
  TRAY_SUBSTITUTE_PATH,
  UPDATE_GATE_PATH,
  isClosePath,
  isPublicBackendPath,
  localHandlerFor,
} from "@/modules/offline/lib/gate.ts";
import { CAPABILITIES } from "@/modules/offline/lib/platform.ts";
import { apiBaseUrl } from "@/modules/offline/server/api-url.ts";
import { permitsFromSession } from "@/modules/offline/lib/pending-items.ts";
import { sessionCookieName, sessionUsesSecureCookie } from "@/modules/offline/lib/session-cookie.ts";
import { describeStorageFailure } from "@/modules/offline/lib/db/failures.ts";
import type { SqlDriver } from "@/modules/offline/lib/db/driver.ts";

/** G1: la web no tiene modo offline. Ni siquiera revela que la ruta existe. */
const OFFLINE_DISABLED_BODY = { success: false, message: "offline no habilitado" };

/** §8: la operacion exige backend. La UI muestra "esto necesita internet". */
const NEEDS_INTERNET_BODY = {
  success: false,
  offline: true,
  code: "NEEDS_INTERNET",
  message: "Esta operación necesita internet",
};

/** Fallo interno: se registra en el log del sidecar, nunca se manda al cliente. */
const INTERNAL_ERROR_BODY = {
  success: false,
  offline: true,
  message: "No se pudo resolver la operación en la terminal",
};

interface ProxyBody {
  url?: unknown;
  method?: unknown;
  data?: unknown;
  params?: unknown;
  headers?: unknown;
}

export async function POST(req: NextRequest) {
  try {
    // S9/G1: en web esta ruta no existe.
    if (!CAPABILITIES.offline) {
      return NextResponse.json(OFFLINE_DISABLED_BODY, { status: 404 });
    }

    const payload = (await req.json().catch(() => null)) as ProxyBody | null;

    if (payload === null || typeof payload !== "object") {
      return NextResponse.json(
        { success: false, offline: true, message: "cuerpo invalido" },
        { status: 400 },
      );
    }

    const url = typeof payload.url === "string" ? payload.url.trim() : "";

    if (url === "") {
      return NextResponse.json(
        { success: false, offline: true, message: "falta la url" },
        { status: 400 },
      );
    }

    const method = typeof payload.method === "string" && payload.method.trim() !== ""
      ? payload.method.trim().toUpperCase()
      : "GET";
    const params = esRegistro(payload.params) ? payload.params : {};
    const headersDelCliente = cabecerasDeTexto(payload.headers);

    // S28/F1: portero de actualizacion. Es lectura local del turno y la cola, sin
    // datos del agente: la consulta el shell de Tauri por loopback antes de
    // instalar. Se responde antes de exigir sesion para que funcione tambien en
    // la pantalla de login (una terminal sin turno abierto puede actualizarse).
    if (url === UPDATE_GATE_PATH) {
      return await resolverPorteroActualizacion();
    }

    // Login: es la unica ruta que se llama SIN sesion (todavia no hay agente).
    // En web va por /api/proxy, que no exige token; en escritorio pasa por aca,
    // y exigirle sesion era rechazar el propio login con "sin sesion".
    if (isPublicBackendPath(url)) {
      const basePublica = apiBaseUrl();

      if (!basePublica) {
        return NextResponse.json(
          { success: false, message: "API_URL no configurada" },
          { status: 500 },
        );
      }

      const { createAxiosForwarder } = await import("@/modules/offline/server/forward.ts");
      const respuestaPublica = await createAxiosForwarder(basePublica).forward({
        url,
        method,
        data: payload.data,
        params,
        headers: cabecerasHaciaElBackend({}, headersDelCliente, req),
      });

      if (!respuestaPublica.ok) {
        // Sin red no hay login posible: la UI muestra "se necesita internet" (A1).
        return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
      }

      return NextResponse.json(respuestaPublica.body, { status: respuestaPublica.status });
    }

    // El agente ya esta autenticado por next-auth (cookie httpOnly, mismo origen
    // que la web: §4). Sin token no hay agente al que atribuir la venta.
    // El nombre de la cookie lo fija auth.config.ts (__Secure- en production).
    // getToken() lo deduce de NEXTAUTH_URL (http en el sidecar) y buscaba otra,
    // asi que todas las llamadas autenticadas daban 401 "sin sesion".
    const token = await getToken({
      req,
      secret: process.env.NEXTAUTH_SECRET,
      cookieName: sessionCookieName(process.env.NODE_ENV),
      secureCookie: sessionUsesSecureCookie(process.env.NODE_ENV),
    });

    if (token === null || token === undefined) {
      return NextResponse.json(
        { success: false, offline: true, message: "sin sesión" },
        { status: 401 },
      );
    }

    const usuario = esRegistro((token as { user?: unknown }).user)
      ? ((token as { user: Record<string, unknown> }).user)
      : {};
    const agent = {
      id: typeof usuario.id === "string" ? usuario.id.trim() : "",
      pharmacyId: typeof usuario.pharmacyId === "string" ? usuario.pharmacyId.trim() : "",
    };

    if (agent.id === "") {
      return NextResponse.json(
        { success: false, offline: true, message: "sin sesión" },
        { status: 401 },
      );
    }

    // H4: los permisos del agente viajan al handler. Sin esto las salidas de la
    // bandeja responden 403 en la app real, porque el contexto no los trae.
    const permits = permitsFromSession(usuario);

    const accessToken = (token as { accessToken?: unknown }).accessToken;
    const tokenAgente =
      typeof accessToken === "string" && accessToken.trim() !== "" ? accessToken : null;
    const cabecerasBackend = cabecerasHaciaElBackend(token, headersDelCliente, req);

    // S21/B3/B4/B6: cualquier request local despierta el turno tras un reinicio.
    // Guarda el token de la sesion y, si ya hay token + lease usable en SQLite,
    // rearma las filas colgadas y enciende el loop de sync (una sola vez).
    try {
      await prepararArranqueSync(tokenAgente);
    } catch {
      // Sin base local la terminal puede seguir online; el camino local avisa
      // aparte cuando falta OFFLINE_DB_PATH.
    }

    // Sonda real de conectividad (A7, D11): la UI pregunta `?probe=1` y recibe
    // el resultado explicito del backend, sin depender de la ruta pedida.
    if (req.nextUrl.searchParams.get("probe") === "1") {
      return await resolverSonda();
    }

    // Estado de la cola del turno: lo consumen el indicador, la bandeja y el
    // bloqueo de cierre. Es lectura local, no necesita sonda ni backend (A3, C1).
    if (url === LOCAL_STATUS_PATH) {
      return await resolverEstadoLocal();
    }

    // Conteo fisico de un lote negativo (§6.3): sin esto el cierre queda trabado.
    if (url === COUNT_PATH) {
      return await resolverConteo(payload.data);
    }

    // Ciclo de sincronizacion a pedido (D1): la UI o el loop lo disparan.
    if (url === SYNC_PATH) {
      return await resolverSync(apiBaseUrl());
    }

    // Abrir turno offline: el backend firma el permiso y la terminal lo verifica
    // y lo guarda. Es la unica operacion que crea autoridad para vender sin red.
    if (url === LEASE_PATH) {
      return await resolverLease(payload.data, cabecerasBackend);
    }

    // Intencion de venta antes de imprimir/cobrar (S26 / B2, D11). Es local y
    // barata: no necesita red ni turno abierto, solo el agente autenticado.
    if (
      url === SALE_INTENT_PATH ||
      url === SALE_INTENT_CLEAR_PATH ||
      url === SALE_INTENT_LINK_PATH ||
      url === SALE_INTENT_DISCARD_PATH ||
      url === FISCAL_RESERVA_PATH
    ) {
      return await resolverIntencionVenta({ url, method, data: payload.data, agent });
    }

    // Salidas legales de la bandeja (S16, S17): exigen turno abierto y red.
    // Completar y Sustituir rearman la venta local; Anular con devolucion emite
    // la nota de credito online y encola la devolucion como solicitud.
    if (
      url === TRAY_COMPLETE_PATH ||
      url === TRAY_SUBSTITUTE_PATH ||
      url === TRAY_REFUND_PATH
    ) {
      return await resolverSalidaBandeja({
        url,
        method,
        data: payload.data,
        params,
        agent,
        permits,
        headers: cabecerasBackend,
      });
    }

    const baseUrl = apiBaseUrl();

    if (!baseUrl) {
      console.error("❌ [Offline] MARA_POS_API_URL/NEXT_PUBLIC_API_URL no está definida");
      return NextResponse.json(
        { success: false, message: "API_URL no configurada" },
        { status: 500 },
      );
    }

    const [{ createAxiosForwarder }, { resolveBackendResult }] = await Promise.all([
      import("@/modules/offline/server/forward.ts"),
      import("@/modules/offline/server/backend-response.ts"),
    ]);
    const forwarder = createAxiosForwarder(baseUrl);

    // Las sondas reales (`?probe=1`) se responden arriba con el resultado
    // explicito del backend; una request normal asume online y el forwarder
    // avisa si la red falla (§3: sondas activas, nunca `navigator.onLine`).
    const online = true;

    const destino = decideRoute({ offlineEnabled: CAPABILITIES.offline, online, method, path: url });

    if (destino === "unsupported") {
      return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
    }

    if (destino === "backend") {
      const respuesta = await forwarder.forward({
        url,
        method,
        data: payload.data,
        params,
        headers: cabecerasBackend,
      });

      // C2/S4: el cierre exige internet. Si su envio NO confirma (red caida,
      // timeout o backend caido), el turno local entra en CIERRE_PENDIENTE y el
      // cierre se encola para que el loop de sincronizacion lo reintente. Si el
      // backend confirma o rechaza con un 4xx, la respuesta online no cambia.
      if (isClosePath(url)) {
        const { closeSendUnconfirmed, closeAlreadyClosed } = await import(
          "@/modules/offline/server/close-pending.ts"
        );

        if (closeSendUnconfirmed(respuesta)) {
          return await resolverCierrePendiente(payload.data, respuesta);
        }

        if (closeAlreadyClosed(respuesta)) {
          try {
            const [
              { getOfflineDriver },
              { closeSessionIdFrom },
              { markLeaseClosed },
              { clearPendingClose },
              { markCloseApprovalPending, clearCloseApprovalPending },
              { closeResponseIsPendingApproval },
            ] = await Promise.all([
              import("@/modules/offline/server/store.ts"),
              import("@/modules/offline/server/close-pending.ts"),
              import("@/modules/offline/lib/repos/lease.ts"),
              import("@/modules/offline/lib/repos/cierre-pendiente.ts"),
              import("@/modules/offline/lib/repos/close-approval.ts"),
              import("@/modules/offline/lib/close-approval.ts"),
            ]);
            const driver = await getOfflineDriver();
            const sesionCerrada = closeSessionIdFrom(payload.data, driver);

            if (sesionCerrada !== null) {
              markLeaseClosed(driver, sesionCerrada);
              clearPendingClose(driver);
              driver.run(
                "UPDATE outbox SET state = 'done', next_attempt_at = NULL, last_error = NULL WHERE idempotency_key = ? AND state <> 'done'",
                [`cierre:${sesionCerrada}`],
              );
              if (closeResponseIsPendingApproval(respuesta.ok ? respuesta.body : null)) {
                markCloseApprovalPending(driver, {
                  sesionCajaId: sesionCerrada,
                  at: new Date().toISOString(),
                  lastError: null,
                });
              } else {
                clearCloseApprovalPending(driver);
              }
            }
          } catch {
            // El backend ya confirmo que el turno estaba cerrado.
          }

          return NextResponse.json(
            { success: true, offline: true, alreadyClosed: true, data: respuesta.ok ? respuesta.body : null },
            { status: 200 },
          );
        }

        // Cierre confirmado por el backend: el lease local deja de estar abierto
        // (portero de update y /sesiones/activa offline no pueden seguir viendo
        // el turno como abierto).
        if (respuesta.ok && respuesta.status >= 200 && respuesta.status < 300) {
          try {
            const [
              { getOfflineDriver },
              { closeSessionIdFrom },
              { markLeaseClosed },
              { clearPendingClose },
              { markCloseApprovalPending, clearCloseApprovalPending },
              { closeResponseIsPendingApproval },
            ] = await Promise.all([
              import("@/modules/offline/server/store.ts"),
              import("@/modules/offline/server/close-pending.ts"),
              import("@/modules/offline/lib/repos/lease.ts"),
              import("@/modules/offline/lib/repos/cierre-pendiente.ts"),
              import("@/modules/offline/lib/repos/close-approval.ts"),
              import("@/modules/offline/lib/close-approval.ts"),
            ]);
            const driver = await getOfflineDriver();
            const sesionCerrada = closeSessionIdFrom(payload.data, driver);

            if (sesionCerrada !== null) {
              markLeaseClosed(driver, sesionCerrada);
              clearPendingClose(driver);
              driver.run(
                "UPDATE outbox SET state = 'done', next_attempt_at = NULL, last_error = NULL WHERE idempotency_key = ? AND state <> 'done'",
                [`cierre:${sesionCerrada}`],
              );
              if (closeResponseIsPendingApproval(respuesta.body)) {
                markCloseApprovalPending(driver, {
                  sesionCajaId: sesionCerrada,
                  at: new Date().toISOString(),
                  lastError: null,
                });
              } else {
                clearCloseApprovalPending(driver);
              }
            }
          } catch {
            // El cierre ya confirmo en el backend: no se convierte en error.
          }
        }
      }

      const resolucion = resolveBackendResult(url, respuesta);

      if (resolucion.action === "response") {
        // Un 4xx o un 5xx que no degrada se propaga verbatim (A9, S4).
        return NextResponse.json(resolucion.body, { status: resolucion.status });
      }

      // Red caida o backend 502/503/504 en una escritura encolada (A5, A8): si hay
      // handler local, la venta se guarda local; si no, se avisa.
      return await resolverLocal({
        url,
        method,
        data: payload.data,
        params,
        agent,
        headers: cabecerasBackend,
      });
    }

    return await resolverLocal({
      url,
      method,
      data: payload.data,
      params,
      agent,
      headers: cabecerasBackend,
    });
  } catch (error) {
    // S26: los fallos de la base local tienen su propia respuesta (codigo +
    // mensaje en espanol): base en solo lectura, respaldo o migracion fallidos,
    // base mas nueva que la aplicacion, disco lleno. Nunca el 500 generico.
    const fallo = describeStorageFailure(error);

    if (fallo !== null) {
      console.error("❌ [Offline] Fallo de la base local:", fallo.body.code, fallo.body.message);
      return NextResponse.json(fallo.body, { status: fallo.status });
    }

    // Nunca se filtra un stack trace al cliente. El detalle queda en el log del
    // sidecar, que es donde lo mira el soporte.
    console.error("❌ [Offline] Error:", error instanceof Error ? error.message : error);

    return NextResponse.json(INTERNAL_ERROR_BODY, { status: 500 });
  }
}

interface LocalRequest {
  url: string;
  method: string;
  data: unknown;
  params: Record<string, unknown>;
  agent: { id: string; pharmacyId: string };
  headers: Record<string, string>;
}

/**
 * Marca un lote como contado fisicamente. Es local: el conteo se hace en el
 * anaquel, no en el backend.
 */
async function resolverConteo(data: unknown): Promise<NextResponse> {
  const [{ getOfflineDriver }, { markLotCountedRequest }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/count-lot.ts"),
  ]);

  const driver = await getOfflineDriver();
  const resultado = markLotCountedRequest(driver, data, new Date().toISOString());

  return NextResponse.json(resultado.body, { status: resultado.status });
}

interface IntencionVentaRequest {
  url: string;
  method: string;
  data: unknown;
  agent: { id: string; pharmacyId: string };
}

/**
 * Intencion de venta antes de imprimir/cobrar (S26 / casos B2 y D11).
 *
 * Es una escritura local barata que el POS hace antes de imprimir el ticket: no
 * exige turno abierto (el lease se emite al abrir caja y una venta online puede
 * cobrarse con el turno ya abierto), pero pasa por la misma guarda de escritura
 * de la base: en modo solo lectura o sin espacio se rechaza con codigo y mensaje
 * en vez de cobrar una venta que no se va a poder guardar.
 */
async function resolverIntencionVenta(request: IntencionVentaRequest): Promise<NextResponse> {
  const [{ getOfflineDriver, checkWriteAllowed }, { handleOfflineRequest }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/dispatch.ts"),
  ]);

  const rechazo = checkWriteAllowed();

  if (rechazo !== null) {
    return NextResponse.json(
      { success: false, offline: true, code: rechazo.code, message: rechazo.message },
      { status: rechazo.status },
    );
  }

  const driver = await getOfflineDriver();
  const resultado = await handleOfflineRequest({
    driver,
    path: request.url,
    method: request.method,
    body: request.data,
    params: {},
    agent: request.agent,
    now: new Date().toISOString(),
  });

  return NextResponse.json(resultado.body, { status: resultado.status });
}

/**
 * Estado exacto del turno desde SQLite (A3, C1).
 *
 * Barato a proposito: la UI lo sondea cada pocos segundos, asi que no abre nada
 * nuevo (el driver esta memoizado por proceso) ni toca la red.
 */
async function resolverEstadoLocal(): Promise<NextResponse> {
  const [{ getOfflineDriver }, { readTraySnapshot }, { lastSyncSummary }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/status.ts"),
    import("@/modules/offline/server/sync-runner.ts"),
  ]);

  const driver = await getOfflineDriver();

  return NextResponse.json({
    success: true,
    offline: true,
    // D11/S21: el ultimo resultado del loop de sync viaja al indicador, que lo
    // convierte en `sync-result` una sola vez.
    data: { ...readTraySnapshot(driver), lastSync: lastSyncSummary() },
  });
}

/**
 * Portero de la actualizacion del ejecutable (S28 / caso F1): turno abierto y
 * cola con pendientes difieren la instalacion, con el motivo explicito.
 *
 * Falla cerrado: si la base local no se puede abrir o leer, la respuesta es un
 * rechazo con motivo, nunca un "se puede actualizar".
 */
async function resolverPorteroActualizacion(): Promise<NextResponse> {
  const [{ getOfflineDriver }, { readUpdateGate }, { unknownUpdateGate }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/update-gate.ts"),
    import("@/modules/offline/lib/update-state.ts"),
  ]);

  try {
    const driver = await getOfflineDriver();
    const gate = readUpdateGate(driver);

    return NextResponse.json({ success: true, offline: true, data: gate });
  } catch (error) {
    const detalle = error instanceof Error ? error.message : String(error);

    return NextResponse.json({
      success: true,
      offline: true,
      data: {
        ...unknownUpdateGate(detalle),
        turnOpen: false,
        counts: { pending: 0, conflicts: 0, zPending: 0, uncountedNegatives: 0 },
        readError: detalle,
      },
    });
  }
}

/**
 * Cierre de caja cuyo envio no confirmo (C2): deja el turno en CIERRE_PENDIENTE
 * y encola la operacion `cierre` en la misma cola que ventas, arqueo y Z.
 *
 * Responde con el rechazo explicito (409, codigo CIERRE_PENDIENTE): la pantalla
 * de cierre no debe creer que el turno se cerro cuando el backend no lo confirmo,
 * y el cajero lee que no se vende mas y que solo queda sincronizar y reintentar.
 */
async function resolverCierrePendiente(
  data: unknown,
  respuesta: { ok: boolean; status?: number; message?: string; body?: unknown },
): Promise<NextResponse> {
  const [{ getOfflineDriver, checkWriteAllowed }, { registerPendingClose, closeSessionIdFrom }, { CIERRE_PENDIENTE_CODE, CIERRE_PENDIENTE_MESSAGE }] =
    await Promise.all([
      import("@/modules/offline/server/store.ts"),
      import("@/modules/offline/server/close-pending.ts"),
      import("@/modules/offline/lib/close-guard.ts"),
    ]);

  const driver = await getOfflineDriver();

  // La base en solo lectura o sin espacio no puede registrar el estado pendiente.
  const rechazo = checkWriteAllowed();

  if (rechazo !== null) {
    return NextResponse.json(
      { success: false, offline: true, code: rechazo.code, message: rechazo.message },
      { status: rechazo.status },
    );
  }

  const sesionCajaId = closeSessionIdFrom(data, driver);

  if (sesionCajaId === null) {
    // Sin turno abierto en esta terminal no hay a que atar el cierre pendiente.
    return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
  }

  const detalle = respuesta.ok === true
    ? `HTTP ${String(respuesta.status ?? "")}`.trim()
    : (respuesta.message ?? "sin respuesta del backend");

  const payload = data ?? {};
  const registro = registerPendingClose(driver, {
    sesionCajaId,
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? { ...(payload as Record<string, unknown>), sesion_caja_id: sesionCajaId }
        : { sesion_caja_id: sesionCajaId },
    at: new Date().toISOString(),
    lastError: detalle,
  });

  return NextResponse.json(
    {
      success: false,
      offline: true,
      code: CIERRE_PENDIENTE_CODE,
      pending: true,
      sesionCajaId: registro.close.sesionCajaId,
      outboxSeq: registro.item.seq,
      message: `El envío del cierre no se confirmó (${detalle}). ${CIERRE_PENDIENTE_MESSAGE}`,
    },
    { status: 409 },
  );
}

/**
 * Sonda de conectividad real (A7, D11): prueba el backend con el mismo camino
 * barato que usa el gate y responde el resultado explicito a la UI.
 */
async function resolverSonda(): Promise<NextResponse> {
  const baseUrl = apiBaseUrl();

  if (baseUrl === "") {
    return NextResponse.json(
      { success: false, message: "API_URL no configurada" },
      { status: 500 },
    );
  }

  const { createAxiosForwarder, PROBE_TIMEOUT_MS } = await import(
    "@/modules/offline/server/forward.ts"
  );
  // Sonda con timeout corto: el cajero esta cobrando. El reenvio normal usa el
  // timeout del proxy web (30 s).
  const online = await backendResponde(
    createAxiosForwarder(baseUrl, { timeoutMs: PROBE_TIMEOUT_MS }),
  );

  return NextResponse.json({ success: true, offline: !online, data: { online } });
}

/**
 * Arranque del sidecar tras un reinicio (S21): guarda el token de la sesion
 * actual y, si ya hay token + lease vigente, rearma la cola y enciende el loop
 * de sincronizacion. Corre en cualquier request local, no solo en el lease.
 */
async function prepararArranqueSync(accessToken: string | null): Promise<void> {
  const [{ getOfflineDriver, offlineReadOnly }, { saveAgentToken, resumeSyncForBoot, loadAgentToken }] =
    await Promise.all([
      import("@/modules/offline/server/store.ts"),
      import("@/modules/offline/server/sync-runner.ts"),
    ]);

  const driver = await getOfflineDriver();

  // S26/B7: con la base en modo solo lectura no se guarda token ni se enciende
  // ningun loop que escriba en SQLite: la terminal solo consulta y exporta.
  if (offlineReadOnly() !== null) return;

  if (accessToken !== null) {
    saveAgentToken(driver, accessToken);
  }

  const baseUrl = apiBaseUrl();

  if (baseUrl === "") return;

  const { createAxiosForwarder } = await import("@/modules/offline/server/forward.ts");
  const forwarder = createAxiosForwarder(baseUrl);
  const boot = resumeSyncForBoot(driver, forwarder);

  if (boot.resumed) {
    const [{ loadLease }, { ensureCatalogRefreshLoop }] = await Promise.all([
      import("@/modules/offline/lib/repos/lease.ts"),
      import("@/modules/offline/server/catalog-sync.ts"),
    ]);
    const lease = loadLease(driver);

    if (lease !== null) {
      ensureCatalogRefreshLoop(driver, forwarder, {
        pharmacyId: lease.pharmacyId,
        headers: (): Record<string, string> => {
          const token = loadAgentToken(driver);
          return token === null ? {} : { Authorization: `Bearer ${token}` };
        },
      });
    }
  }
}

/**
 * Emite (o renueva) el permiso offline del turno contra el backend.
 *
 * El backend responde el lease firmado; la terminal verifica la firma con la
 * clave publica que el mismo backend publica, lo guarda en SQLite y recien
 * entonces lo usa como autorizacion para vender sin red.
 */
async function resolverLease(
  data: unknown,
  headers: Record<string, string>,
): Promise<NextResponse> {
  const baseUrl = apiBaseUrl();

  if (!baseUrl) {
    return NextResponse.json(
      { success: false, message: "API_URL no configurada" },
      { status: 500 },
    );
  }

  const [{ getOfflineDriver, checkWriteAllowed }, { issueLease }, { createAxiosForwarder }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/lease.ts"),
    import("@/modules/offline/server/forward.ts"),
  ]);

  const cuerpo = (typeof data === "object" && data !== null ? data : {}) as {
    sesionCajaId?: unknown;
    terminalId?: unknown;
    maxOfflineHours?: unknown;
  };

  const sesionCajaId = typeof cuerpo.sesionCajaId === "string" ? cuerpo.sesionCajaId.trim() : "";

  if (sesionCajaId === "") {
    return NextResponse.json(
      { success: false, offline: true, message: "falta la sesion de caja" },
      { status: 400 },
    );
  }

  const driver = await getOfflineDriver();
  const forwarder = createAxiosForwarder(baseUrl);

  // S26/B7/B8: emitir el lease escribe en la base local (lease, tasa, catalogo).
  const rechazo = checkWriteAllowed();

  if (rechazo !== null) {
    return NextResponse.json(
      { success: false, offline: true, code: rechazo.code, message: rechazo.message },
      { status: rechazo.status },
    );
  }

  const resultado = await issueLease(driver, forwarder, {
    sesionCajaId,
    terminalId: typeof cuerpo.terminalId === "string" ? cuerpo.terminalId : undefined,
    maxOfflineHours:
      typeof cuerpo.maxOfflineHours === "number" ? cuerpo.maxOfflineHours : undefined,
    now: new Date().toISOString(),
    headers,
  });

  if (!resultado.ok) {
    return NextResponse.json(
      { success: false, offline: true, code: resultado.code, message: resultado.message },
      { status: resultado.code === "BACKEND" ? 502 : 409 },
    );
  }

  // Con el turno abierto se engancha el cache al broker de deltas y arrancan el
  // loop de sincronizacion y el refresco HTTP del catalogo. Si el broker no esta
  // configurado o se cae, el catalogo se refresca igual por HTTP (E4).
  void Promise.all([
    import("@/modules/offline/server/delta-subscriber.ts"),
    import("@/modules/offline/server/sync-runner.ts"),
    import("@/modules/offline/server/catalog-sync.ts"),
  ])
    .then(async ([{ ensureDeltaSubscriber }, { ensureSyncLoop, loadAgentToken }, { ensureCatalogRefreshLoop }]) => {
      const enganchado = await ensureDeltaSubscriber(driver, resultado.lease.pharmacyId);
      ensureSyncLoop(driver, forwarder);
      ensureCatalogRefreshLoop(driver, forwarder, {
        pharmacyId: resultado.lease.pharmacyId,
        headers: (): Record<string, string> => {
          const token = loadAgentToken(driver);
          return token === null ? headers : { Authorization: `Bearer ${token}` };
        },
      });
      return enganchado;
    })
    .catch(() => false);

  return NextResponse.json({ success: true, offline: true, data: resultado.lease });
}

/**
 * Fuerza un ciclo de sincronizacion y devuelve el resumen (D1).
 */
async function resolverSync(baseUrl: string): Promise<NextResponse> {
  if (baseUrl.trim() === "") {
    return NextResponse.json(
      { success: false, message: "API_URL no configurada" },
      { status: 500 },
    );
  }

  const [{ getOfflineDriver }, { createAxiosForwarder }, { runOfflineSync }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/forward.ts"),
    import("@/modules/offline/server/sync-runner.ts"),
  ]);

  const driver = await getOfflineDriver();
  const summary = await runOfflineSync(driver, { forwarder: createAxiosForwarder(baseUrl) });

  return NextResponse.json({ success: true, offline: true, data: summary });
}

interface SalidaBandejaRequest {
  url: string;
  method: string;
  data: unknown;
  params: Record<string, unknown>;
  agent: { id: string; pharmacyId: string };
  /** H4: permisos del agente autenticado, en la forma que espera `canOpenTray`. */
  permits: readonly string[];
  headers: Record<string, string>;
}

/**
 * Ejecuta una salida legal de la bandeja en el sidecar.
 *
 * Mantiene la misma guarda que las escrituras locales: sin lease vigente no se
 * opera. Ademas las tres salidas necesitan red (la UI lo explica con el motivo
 * y el backend confirma la operacion); si no hay forwarder o el backend no
 * responde, se devuelve 503 NEEDS_INTERNET sin tocar SQLite.
 */
async function resolverSalidaBandeja(request: SalidaBandejaRequest): Promise<NextResponse> {
  const baseUrl = apiBaseUrl();

  const [
    { getOfflineDriver },
    { handleOfflineRequest },
    { leaseGate },
    { createAxiosForwarder, PROBE_TIMEOUT_MS },
  ] = await Promise.all([
      import("@/modules/offline/server/store.ts"),
      import("@/modules/offline/server/dispatch.ts"),
      import("@/modules/offline/server/lease.ts"),
      import("@/modules/offline/server/forward.ts"),
    ]);

  const driver = await getOfflineDriver();
  const now = new Date().toISOString();

  // S27: el portero del lease devuelve el codigo y el mensaje exactos (turno
  // ausente o vencido, reloj manipulado, lease de otra terminal o farmacia).
  const gate = leaseGate(driver, now);

  if (!gate.ok) {
    return NextResponse.json(
      { success: false, offline: true, code: gate.code, message: gate.message },
      { status: 409 },
    );
  }

  if (baseUrl === "") {
    return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
  }

  const forwarder = createAxiosForwarder(baseUrl);

  // El portero de salidas es una sonda: timeout corto. La salida en si usa el
  // forwarder con el timeout normal.
  if (
    !(await backendResponde(
      createAxiosForwarder(baseUrl, { timeoutMs: PROBE_TIMEOUT_MS }),
    ))
  ) {
    return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
  }

  const resultado = await handleOfflineRequest({
    driver,
    path: request.url,
    method: request.method,
    body: request.data,
    params: request.params,
    agent: request.agent,
    permits: request.permits,
    now,
    forwarder,
    headers: request.headers,
    online: true,
  });

  return NextResponse.json(resultado.body, { status: resultado.status });
}

/**
 * Resuelve el request contra la base local.
 *
 * La base se abre recien aca y con `import()` dinamico: en web este camino no se
 * ejecuta nunca (G4).
 */
async function resolverLocal(request: LocalRequest): Promise<NextResponse> {
  const handler = localHandlerFor(request.url);

  if (handler === null) {
    return NextResponse.json(NEEDS_INTERNET_BODY, { status: 503 });
  }

  const [{ getOfflineDriver, checkWriteAllowed }, { handleOfflineRequest }] = await Promise.all([
    import("@/modules/offline/server/store.ts"),
    import("@/modules/offline/server/dispatch.ts"),
  ]);

  const driver = await getOfflineDriver();

  // A1/A4: sin permiso de turno vigente y firmado no se vende sin red. Abrir caja
  // exige internet, y ese es el unico momento en que se emite el permiso.
  if (handler.write === true) {
    // S26/B7/B8: la base en solo lectura o sin espacio rechaza la escritura
    // antes de mirar el turno: el motivo real es lo que el cajero necesita ver.
    const rechazo = checkWriteAllowed();

    if (rechazo !== null) {
      return NextResponse.json(
        { success: false, offline: true, code: rechazo.code, message: rechazo.message },
        { status: rechazo.status },
      );
    }

    const { leaseGate } = await import("@/modules/offline/server/lease.ts");
    const gate = leaseGate(driver, new Date().toISOString());

    if (!gate.ok) {
      return NextResponse.json(
        { success: false, offline: true, code: gate.code, message: gate.message },
        { status: 409 },
      );
    }
  }

  const resultado = await handleOfflineRequest({
    driver,
    path: request.url,
    method: request.method,
    body: request.data,
    params: request.params,
    agent: request.agent,
    now: new Date().toISOString(),
  });

  // S22/E4: en el camino local, si el TTL del catalogo vencio se refresca en
  // segundo plano. No se espera: un backend lento o caido nunca frena la venta.
  void refrescarCatalogoEnSegundoPlano(driver, request);

  return NextResponse.json(resultado.body, { status: resultado.status });
}

async function refrescarCatalogoEnSegundoPlano(
  driver: SqlDriver,
  request: LocalRequest,
): Promise<void> {
  try {
    const baseUrl = apiBaseUrl();

    if (baseUrl === "") return;

    const [{ offlineReadOnly }, { createAxiosForwarder }, { refreshCatalogIfStale }, { loadLease }] =
      await Promise.all([
        import("@/modules/offline/server/store.ts"),
        import("@/modules/offline/server/forward.ts"),
        import("@/modules/offline/server/catalog-sync.ts"),
        import("@/modules/offline/lib/repos/lease.ts"),
      ]);

    // S26/B7: el refresco escribe el cache; en solo lectura no se intenta.
    if (offlineReadOnly() !== null) return;
    const pharmacyId = loadLease(driver)?.pharmacyId || request.agent.pharmacyId;

    if (pharmacyId === "") return;

    await refreshCatalogIfStale(driver, createAxiosForwarder(baseUrl), {
      pharmacyId,
      headers: request.headers,
      now: new Date().toISOString(),
    });
  } catch {
    // El cache viejo sigue sirviendo; el siguiente request o el loop reintenta.
  }
}

/**
 * Sonda barata: `GET /Rate` es el endpoint mas liviano del API y ya lo usa el POS.
 *
 * Cualquier respuesta HTTP cuenta como "hay red", incluso un 4xx/5xx (§3): el
 * backend contesto, el problema es suyo, no de la conexion de la caja.
 */
async function backendResponde(forwarder: {
  forward: (req: { url: string; method: string; data?: unknown }) => Promise<{ ok: boolean }>;
}): Promise<boolean> {
  const respuesta = await forwarder.forward({
    url: "/Rate",
    method: "GET",
    data: { Moneda: "USD" },
  });

  return respuesta.ok;
}

/**
 * Cabeceras hacia el backend, con el mismo criterio que el proxy: el token de la
 * sesion manda, y si no hay, se reenvia el `Authorization` que ya traia el request.
 */
function cabecerasHaciaElBackend(
  token: unknown,
  delCliente: Record<string, string>,
  req: NextRequest,
): Record<string, string> {
  const cabeceras: Record<string, string> = { "Content-Type": "application/json", ...delCliente };
  const delToken =
    token !== null && typeof token === "object"
      ? (token as { accessToken?: unknown }).accessToken
      : undefined;
  const reenviado =
    req.headers.get("authorization") ??
    delCliente.Authorization ??
    delCliente.authorization ??
    null;

  if (typeof delToken === "string" && delToken.trim() !== "") {
    cabeceras.Authorization = `Bearer ${delToken}`;
  } else if (reenviado !== null) {
    cabeceras.Authorization = reenviado;
  }

  return cabeceras;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

/** Solo cabeceras con valor de texto: el resto se ignora en vez de viajar raro. */
function cabecerasDeTexto(valor: unknown): Record<string, string> {
  if (!esRegistro(valor)) {
    return {};
  }

  const cabeceras: Record<string, string> = {};

  for (const [clave, contenido] of Object.entries(valor)) {
    if (typeof contenido === "string") {
      cabeceras[clave] = contenido;
    }
  }

  return cabeceras;
}
