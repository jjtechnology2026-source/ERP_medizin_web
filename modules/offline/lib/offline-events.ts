// Bus de eventos de la UI offline (S2, S9 / casos A1, A3, C1, C8, D4, D5, D6, G1
// de `odd/tasks/pos-offline-desktop.md`).
//
// POR QUE UN BUS Y NO UN ESTADO COMPARTIDO: el unico punto del transporte que ve
// la respuesta del sidecar es el interceptor del cliente (`modules/core/api`, T10),
// y el unico punto que puede avisar al cajero es la UI. El bus es ese lazo: el
// interceptor traduce la respuesta a un evento y la UI escucha. Ni el interceptor
// conoce componentes, ni la UI conoce axios.
//
// DOS REGLAS QUE PROTEGEN LA VENTA:
// 1. `emitOffline` NUNCA lanza. Corre dentro del interceptor de respuesta, y una
//    excepcion ahi rompe el cobro de una venta ya cobrada. Un oyente roto se
//    ignora y los demas siguen recibiendo el evento.
// 2. `readOfflineEventFromResponse` es total: cualquier cosa que no reconozca
//    devuelve `null`. En la web el backend nunca contesta `offline: true` ni
//    `NEEDS_INTERNET`, asi que no se emite nada y el comportamiento es identico
//    al de hoy (G1, S9).

import type { SyncCycleSummary } from "./sync/engine.ts";

export type OfflineEvent =
  | {
      /** S2: la venta se guardo local y se sincroniza al volver el internet. */
      type: "order-saved-local";
      orderId: string;
      /** Unidades menores (centimos), como toda la base local. 0 si no vino. */
      total: number;
    }
  | {
      /** §8: la operacion exige backend (`NEEDS_INTERNET`). */
      type: "needs-internet";
      /** Nombre legible de la operacion: "cierre de caja", "traspaso", ... */
      operation: string;
    }
  | { /** A1: no hay turno abierto en esta terminal. */ type: "no-session" }
  | { type: "sync-result"; summary: SyncCycleSummary }
  | {
      /** A7/D11: la sonda con histeresis cambia el estado de conexion. */
      type: "connectivity";
      offline: boolean;
    }
  | { /** H4: una venta necesita a una persona (bandeja). */ type: "conflict"; orderId: string }
  | { /** T20: una salida legal de la bandeja cambio la cola local. */ type: "tray-refresh" };

export type OfflineListener = (event: OfflineEvent) => void;

/**
 * Oyentes vivos. Es de modulo y no de React a proposito: el interceptor del
 * cliente no es un componente y tiene que poder publicar sin contexto.
 */
const listeners = new Set<OfflineListener>();

/**
 * Suscribe un oyente y devuelve su des-suscriptor.
 *
 * Desuscribir dos veces es inofensivo: la UI se desmonta y se vuelve a montar
 * (navegacion, HMR) sin dejar oyentes colgados ni fallar.
 */
export function subscribeOffline(listener: OfflineListener): () => void {
  if (typeof listener !== "function") {
    return () => {};
  }

  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/**
 * Publica un evento a todos los oyentes.
 *
 * Nunca lanza: cada oyente corre aislado. Se itera sobre una copia porque un
 * oyente puede desuscribirse (o suscribir a otro) mientras corre.
 */
export function emitOffline(event: OfflineEvent): void {
  if (event === null || typeof event !== "object" || typeof event.type !== "string") {
    return;
  }

  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // Un oyente roto no puede llevarse al emisor ni a los demas oyentes: este
      // bus corre dentro del interceptor de una venta ya cobrada.
    }
  }
}

/**
 * Traduce una respuesta del API a un evento de UI, o `null` si no hay nada que
 * avisar.
 *
 * Se miran primero los `code` explicitos (§8) y despues la venta local (`offline`
 * con `orderId`), porque una respuesta sin turno tambien trae `offline: true` y no
 * es una venta guardada (A1).
 */
export function readOfflineEventFromResponse(payload: unknown, url: string): OfflineEvent | null {
  // Las rutas de fondo (auditoria automatica y sondeo de tasa) golpean el
  // sidecar sin red y reciben 503 NEEDS_INTERNET: eso no puede abrir el modal de
  // "necesita internet" en cada venta offline ni una vez por minuto.
  if (isBackgroundPath(url)) {
    return null;
  }

  if (!esRegistro(payload)) {
    return null;
  }

  if (payload.code === "NEEDS_INTERNET") {
    return { type: "needs-internet", operation: offlineOperationFor(url) };
  }

  if (payload.code === "NO_SESSION") {
    return { type: "no-session" };
  }

  if (payload.offline === true) {
    const orderId = textoNoVacio(payload.orderId);

    // Sin id no hay a que atribuir la venta: no se inventa un aviso.
    return orderId === null ? null : { type: "order-saved-local", orderId, total: monto(payload.total) };
  }

  return null;
}

/**
 * Evento a publicar para una respuesta, ya filtrado por plataforma.
 *
 * Es la guarda de produccion (G1, S9): con la capacidad apagada devuelve `null`
 * aunque la respuesta se parezca a una offline, asi el interceptor del cliente no
 * puede emitir nada en la web. Vive aca y no en el cliente para poder probarla.
 */
export function offlineEventFor(
  capabilities: { offline: boolean },
  payload: unknown,
  url: string,
): OfflineEvent | null {
  return capabilities.offline === true ? readOfflineEventFromResponse(payload, url) : null;
}

/**
 * `true` si el path es una peticion de fondo que nunca debe avisar al cajero.
 *
 * La auditoria automatica (`/admin/audit/logs` y el resto de `/admin/audit/...`)
 * y el sondeo de la tasa (`/Rate`) no los dispara una persona: sus fallos sin red
 * se resuelven solos (la cola los reintenta o se usa la tasa congelada).
 */
export function isBackgroundPath(url: string): boolean {
  const path = normalizarPath(url);

  return /(^|\/)admin\/audit(\/|$)/.test(path) || /(^|\/)rate$/.test(path);
}

/**
 * Nombre legible de la operacion que exige internet, derivado del path del API
 * (§8, casos C1 cierre de caja, C8 traspaso, D4 credito, D5 anulacion, D6
 * devolucion).
 *
 * El path viaja como lo manda el POS (`/Admin/Orders/...`, con query y con barra
 * final), asi que se normaliza antes de buscar. Una ruta sin nombre conocido cae
 * en su ultimo segmento legible: el cajero lee algo con sentido y no un path crudo.
 */
export function offlineOperationFor(url: string): string {
  const path = normalizarPath(url);

  for (const regla of OPERATION_RULES) {
    if (regla.pattern.test(path)) {
      return regla.label;
    }
  }

  return humanizar(ultimoSegmento(path));
}

/**
 * Reglas en orden. El orden importa: `notas-credito` tiene que ganarle a
 * `credito`, y `devoluciones` (D6, se encola) no se confunde con la anulacion (D5,
 * nota de credito al reconectar).
 */
const OPERATION_RULES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(^|\/)sesiones\/cierre(\/|$)/, label: "cierre de caja" },
  { pattern: /(^|\/)sesiones\/apertura(\/|$)/, label: "apertura de caja" },
  { pattern: /traspaso/, label: "traspaso de efectivo" },
  { pattern: /aprobacion|aprobar/, label: "aprobación de cierre" },
  { pattern: /notas?-?credito/, label: "nota de crédito (anulación o devolución)" },
  { pattern: /devolucion|refund/, label: "devolución" },
  { pattern: /credito/, label: "venta a crédito" },
  { pattern: /login|signin|(^|\/)auth(\/|$)/, label: "inicio de sesión" },
];

/** Minusculas, sin query ni hash, sin barra final. Igual criterio que `gate.ts`. */
function normalizarPath(url: string): string {
  const sinQuery = String(url ?? "")
    .split("?")[0]
    .split("#")[0]
    .trim()
    .toLowerCase();

  if (sinQuery === "") {
    return "";
  }

  return sinQuery.replace(/\/+$/, "") || "/";
}

function ultimoSegmento(path: string): string {
  const partes = path.split("/").filter(Boolean);

  return partes.length === 0 ? "" : partes[partes.length - 1];
}

/** `importar_precios` -> `importar precios`. */
function humanizar(segmento: string): string {
  const textoPlano = segmento.replace(/[-_]+/g, " ").trim();

  return textoPlano === "" ? "esta operación" : textoPlano;
}

/**
 * Total en unidades menores. Un total que no es un numero finito no inventa
 * plata: el aviso de S2 no lo necesita y queda 0.
 */
function monto(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : 0;
}

function textoNoVacio(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const valor = raw.trim();

  return valor === "" ? null : valor;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}
