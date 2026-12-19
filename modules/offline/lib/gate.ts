// Decision de ruta del POS offline (S1, S2, S9 / casos A1, A8, A9, G1, G3, G4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo es PURO a proposito: no abre la base, no mira la red, no lee el
// reloj y no importa nada del servidor. Recibe lo que ya sabe la ruta — si el
// modo offline esta habilitado, si hay red, el metodo y el path — y devuelve por
// donde sigue el request. Asi la regla que protege produccion se prueba sin
// Next, sin axios y sin SQLite.
//
// LA PRIMERA REGLA ES LA QUE PROTEGE LA WEB: con `offlineEnabled === false` todo
// va al backend, incluidas las rutas que en desktop se resuelven local. La web no
// tiene base local; si esta regla se invierte, la web empieza a contestar ventas
// desde un SQLite que no existe (G1).
//
// Que existan los globals de Tauri no cambia nada aca: la capacidad la decide el
// build/sidecar (`platform.ts`), nunca el WebView (G3).

/** Ruta local reservada: estado de la cola del turno, sin salir a la red. */
export const LOCAL_STATUS_PATH = "/offline/status";

/**
 * Ruta local reservada: veredicto del portero de actualizacion (S28 / F1). Es
 * lectura local y la consulta el shell de Tauri antes de instalar; no necesita
 * sesion de agente porque solo devuelve si hay turno abierto y cuantos pendientes
 * hay.
 */
export const UPDATE_GATE_PATH = "/offline/update-gate";

/** Ruta local reservada: emite y guarda el permiso del turno (necesita red). */
export const LEASE_PATH = "/offline/lease";

/** Ruta local reservada: marca un lote como contado fisicamente (§6.3). */
export const COUNT_PATH = "/offline/count";

/** Ruta local reservada: fuerza un ciclo de sincronizacion (D1). */
export const SYNC_PATH = "/offline/sync";

/** Ruta local reservada: Completar una venta en conflicto (S16). */
export const TRAY_COMPLETE_PATH = "/offline/tray/complete";

/** Ruta local reservada: Sustituir producto en una venta sin comprobante (S17). */
export const TRAY_SUBSTITUTE_PATH = "/offline/tray/substitute";

/** Ruta local reservada: Anular con devolucion (nota de credito online, D5/D6). */
export const TRAY_REFUND_PATH = "/offline/tray/anular-devolucion";

/** Ruta local reservada: anota la intencion de venta ANTES de imprimir (S26/B2). */
export const SALE_INTENT_PATH = "/offline/sale-intent";

/** Ruta local reservada: limpia la intencion cuando la venta se guardo o se cancelo. */
export const SALE_INTENT_CLEAR_PATH = "/offline/sale-intent/clear";

/** Ruta local reservada: enlaza el comprobante impreso con la venta ya guardada. */
export const SALE_INTENT_LINK_PATH = "/offline/sale-intent/link";

/** Ruta local reservada: descarta el comprobante pendiente con un motivo auditado. */
export const SALE_INTENT_DISCARD_PATH = "/offline/sale-intent/discard";

/** Ruta local reservada: recaptura un Z fisico perdido desde la lectura de la maquina (C10). */
export const Z_RECAPTURE_PATH = "/offline/z/recapture";

/** Ruta local reservada: consume el siguiente correlativo POS80 del bloque del turno (D9). */
export const FISCAL_RESERVA_PATH = "/offline/fiscal-reserva";

export type GateRoute = "backend" | "local" | "queue" | "unsupported";

export interface GateInput {
  /** `CAPABILITIES.offline`: el flag que solo es true en el build de escritorio. */
  offlineEnabled: boolean;
  /** Resultado de la sonda: el backend respondio, o se asume que si. */
  online: boolean;
  /** Metodo HTTP del request original (`GET`, `POST`, ...). */
  method: string;
  /** Path del API tal como lo manda el cliente, con o sin query. */
  path: string;
}

/**
 * Handler local de una ruta.
 *
 * `write` es lo que separa una venta (`queue`: SQLite + outbox) de una consulta
 * (`local`: solo lectura del cache). Una escritura marcada como lectura se
 * perderia en silencio, asi que el flag se prueba ruta por ruta.
 */
export type LocalHandler =
  | {
      kind:
        | "order.created"
        | "transaccion"
        | "arqueo"
        | "z.report"
        | "z.captura"
        | "z.recapture"
        | "tray.complete"
        | "tray.substitute"
        | "tray.refund"
        | "intent.open"
        | "intent.clear"
        | "intent.link"
        | "intent.discard"
        | "fiscal.reserva";
      write: boolean;
    }
  | { kind: "catalog" | "session" | "rate"; write: false };

/**
 * Ruta del catalogo que usa el POS para buscar y escanear productos
 * (`productsService.getCursorInventory` en `modules/products/api`). Lleva el id
 * de la farmacia en el path, por eso se compara con una expresion y no con un
 * literal.
 */
const CATALOG_PATH = /^\/admin\/pharmacy\/[^/]+\/medications\/cursor$/;

/** Captura de la lectura del Z que imprime la maquina fiscal (S15). */
const Z_CAPTURE_PATH = /^\/admin\/farmacias\/[^/]+\/z-reports\/captura-maquina$/;

/** Cierre de caja: exige internet y, si no confirma, deja el turno en CIERRE_PENDIENTE (S4, C2). */
const CLOSE_PATH = /^\/admin\/sesiones\/cierre(?:\/|$)/;

/**
 * Rutas del backend que se llaman SIN sesion: el login (todavia no hay agente
 * autenticado) y el refresh (la sesion vencio). En escritorio van por
 * `/api/offline`, asi que se reenvian antes de la guarda de token.
 */
const PUBLIC_BACKEND_PATHS = [/^\/login_agent$/, /^\/auth\/refresh-token$/];

/** `true` si el path se reenvia al backend sin exigir sesion. */
export function isPublicBackendPath(path: string): boolean {
  const normalizado = normalizePath(path);
  return PUBLIC_BACKEND_PATHS.some((patron) => patron.test(normalizado));
}

/** `true` si el path es el cierre de caja (acepta query, mayusculas y barra final). */
export function isClosePath(path: string): boolean {
  return CLOSE_PATH.test(normalizePath(path));
}

/** Alta / registro del reporte Z en el libro (S15, C9). */
const Z_REPORT_PATH = /^\/admin\/farmacias\/[^/]+\/z-reports$/;

/**
 * Decide por donde sigue el request.
 *
 * Orden de las reglas (y es deliberado):
 * 1. Offline deshabilitado (web): `backend`, siempre. Es la guarda de produccion.
 * 2. Con red: `backend`. Un 4xx/5xx del backend NO es "offline" (§3): el request
 *    se propaga y lo decide el que llama (A9, A10).
 * 3. Sin red y sin handler local: `unsupported`. La UI muestra "esto necesita
 *    internet" en vez de fallar en silencio (login, cierre de caja, traspasos,
 *    aprobaciones, notas de credito: §8).
 * 4. Sin red, handler que escribe: `queue` (SQLite + outbox, A5).
 * 5. Sin red, handler de lectura: `local` (cache, §6.1).
 *
 * `method` no cambia la decision: el handler ya dice si escribe, y la ruta lo
 * lleva para reenviarlo tal cual al backend. Un `GET` a una ruta de escritura
 * sigue siendo `queue`: el path manda.
 */
export function decideRoute(input: GateInput): GateRoute {
  if (!input.offlineEnabled) {
    return "backend";
  }

  if (input.online) {
    return "backend";
  }

  const handler = localHandlerFor(input.path);

  if (handler === null) {
    return "unsupported";
  }

  return handler.write ? "queue" : "local";
}

/**
 * Handler local de un path, o `null` si esa ruta exige backend.
 *
 * Se compara solo contra el path (sin query ni hash), sin distinguir mayusculas y
 * tolerando la barra final: el mismo endpoint viaja como `/admin/Orders/...` desde
 * el POS y como `/admin/orders/...` en un reintento, y ninguna de las dos formas
 * puede quedar sin handler.
 */
export function localHandlerFor(path: string): LocalHandler | null {
  const normalizado = normalizePath(path);

  switch (normalizado) {
    case "/admin/orders/insertorder":
    case "/admin/orders/orders/local":
      // La venta del POS: `insertorder` es la digital y `orders/local` la local.
      // Las dos se guardan igual sin red (S2).
      return { kind: "order.created", write: true };
    case "/admin/transacciones":
      // Movimientos de caja del turno (apertura, gasto, devolucion): libro local.
      return { kind: "transaccion", write: true };
    case "/admin/arqueos":
      // §8: el arqueo se calcula y se guarda local; se sube al cerrar turno.
      return { kind: "arqueo", write: true };
    case "/admin/sesiones/activa":
      // A3: sin red el turno sale del lease firmado, no del backend (§9).
      return { kind: "session", write: false };
    case "/rate":
      // D1/D2: se vende con la tasa congelada al abrir turno.
      return { kind: "rate", write: false };
    case "/offline/tray/complete":
      return { kind: "tray.complete", write: true };
    case "/offline/tray/substitute":
      return { kind: "tray.substitute", write: true };
    case "/offline/tray/anular-devolucion":
      return { kind: "tray.refund", write: true };
    case "/offline/sale-intent":
      // S26/B2/D11: la intencion de venta se escribe antes de imprimir. Es una
      // escritura local (SQLite) y por eso pasa por la misma guarda de la base.
      return { kind: "intent.open", write: true };
    case "/offline/sale-intent/clear":
      return { kind: "intent.clear", write: true };
    case "/offline/sale-intent/link":
      return { kind: "intent.link", write: true };
    case "/offline/sale-intent/discard":
      return { kind: "intent.discard", write: true };
    case "/offline/z/recapture":
      // C10: recaptura de un Z fisico perdido desde la lectura de la maquina.
      // Entra a la misma cola `z.report` y deja auditoria del agente y el motivo.
      return { kind: "z.recapture", write: true };
    case "/offline/fiscal-reserva":
      // D9: consume el siguiente correlativo del bloque POS80 reservado al abrir
      // turno. Es escritura local (avanza el contador del bloque).
      return { kind: "fiscal.reserva", write: true };
    default:
      if (Z_CAPTURE_PATH.test(normalizado)) {
        return { kind: "z.captura", write: true };
      }
      if (Z_REPORT_PATH.test(normalizado)) {
        return { kind: "z.report", write: true };
      }
      return CATALOG_PATH.test(normalizado) ? { kind: "catalog", write: false } : null;
  }
}

/**
 * Base del transporte del cliente.
 *
 * Es lo UNICO que consulta `modules/core/api/client.ts`: devuelve la ruta offline
 * solo cuando la capacidad esta activa, o sea nunca en la web. `/api/proxy` sigue
 * siendo el unico puerto del API de produccion (S1, G4).
 */
export function proxyBaseUrl(capabilities: { offline: boolean }): "/api/proxy" | "/api/offline" {
  return capabilities.offline === true ? "/api/offline" : "/api/proxy";
}

/**
 * Normaliza el path a minusculas, sin query ni hash y sin barras finales.
 * Un path vacio queda `""` (ningun handler); `"/"` queda `"/"`.
 */
function normalizePath(path: string): string {
  const sinQuery = String(path ?? "")
    .split("?")[0]
    .split("#")[0]
    .trim()
    .toLowerCase();

  if (sinQuery === "") {
    return "";
  }

  return sinQuery.replace(/\/+$/, "") || "/";
}
