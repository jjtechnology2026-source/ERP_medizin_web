// Handlers locales del POS offline (S1, S2, S6, S11 / casos A1, A5, A8, D8, D12,
// G4 de `odd/tasks/pos-offline-desktop.md`).
//
// Que es este modulo: el cuerpo de la ruta `/api/offline` cuando la operacion NO
// va al backend. Recibe el request ya parseado, la base del turno y la identidad
// del agente, y devuelve `{ status, body }` con la misma forma que el backend
// (`success`, `offline`). No habla por red, no mira el reloj (la hora entra por
// `now`) y no decide si hay que ir a local: eso lo decidio `gate.ts`.
//
// Las escrituras usan las funciones de los repositorios de T4 y quedan en UNA
// transaccion con su fila del outbox. Una venta guardada sin su fila de la cola no
// se sincronizaria nunca, y una fila sin venta mandaria al backend algo que el
// turno no tiene: por eso van juntas (A5, B1).
//
// DINERO: el API trabaja en unidades mayores (dolares) y la base local en
// unidades menores (centimos). La conversion se hace aca, en el borde, con
// `Math.round`: un centimo inventado descuadra el arqueo.
//
// Lo que NO se puede hacer sin red se responde con `NEEDS_INTERNET` (§8): login,
// cierre de caja, traspasos, aprobaciones y notas de credito no se inventan local.

import { normalizeBarcode } from "../../cash-register/lib/barcode.ts";
import { resolveNotaCreditoPaymentMethod } from "../../facturas/lib/nota-credito-flow.ts";
import type { SqlDriver } from "../lib/db/driver.ts";
import { sealField } from "../lib/db/field-crypto.ts";
import { DISK_FULL_STATUS, diskFullBody, isDiskFullError } from "../lib/db/disk.ts";
import { localHandlerFor, type LocalHandler } from "../lib/gate.ts";
import { enqueue, lastOutboxSeq, releaseBlocked } from "../lib/outbox/engine.ts";
import { monedaDePago } from "../lib/payment-currency.ts";
import {
  clearSaleIntent,
  discardSaleIntent,
  findSaleIntent,
  linkSaleIntent,
  loadSaleIntent,
  mensajeIntencionPendiente,
  recordSaleIntent,
  SALE_INTENT_ID_REQUIRED_CODE,
  SALE_INTENT_PENDING_CODE,
  SALE_INTENT_REASON_REQUIRED_CODE,
} from "../lib/repos/sale-intent.ts";
import { checkWriteAllowed } from "./store.ts";
import {
  effectiveStock,
  findByBarcode,
  findByProductId,
  searchProducts,
  type CatalogProduct,
} from "../lib/repos/catalog.ts";
import { addCashMovement, expectedTotals, saveArqueo } from "../lib/repos/cash-ledger.ts";
import { loadLease } from "../lib/repos/lease.ts";
import { consumeFiscalControl } from "../lib/repos/fiscal-reserva.ts";
import {
  CIERRE_PENDIENTE_CODE,
  CIERRE_PENDIENTE_MESSAGE,
  loadPendingClose,
} from "../lib/repos/cierre-pendiente.ts";
import { logSync } from "../lib/repos/sync-log.ts";
import { isSupervisorApproval, requireOfflinePin, type PinCheckResult } from "../lib/pin.ts";
import {
  assessOrderDiscount,
  DISCOUNT_LIMIT_EXCEEDED_CODE,
  discountLimitMessage,
} from "../lib/discount-limit.ts";
import { getMeta, getNumberMeta, RATE_META_KEY } from "../lib/repos/meta.ts";
import { NEGATIVE_STOCK_LIMIT_MESSAGE, negativeStockGuard, sellGate } from "../lib/stock.ts";
import { localSessionResponse } from "../lib/session-response.ts";
import { createLocalOrder, getLocalOrder, setOrderStatus, type LocalOrderInput } from "../lib/repos/orders.ts";
import { canOpenTray } from "../lib/pending-items.ts";
import { completarVenta, hasFiscalReceipt, sustituirLinea } from "../lib/tray-exits.ts";
import { findPendingZCapture, upsertZReport, zIdempotencyKey } from "../lib/repos/z-pending.ts";
import { validarZPending, type ZModo, type ZPendingInput } from "../lib/z-report.ts";
import type { Forwarder, ForwardRequest, ForwardResult } from "./forward.ts";

/** Respuesta exacta de §8 para lo que exige backend. */
export const NEEDS_INTERNET_BODY = {
  success: false,
  offline: true,
  code: "NEEDS_INTERNET",
  message: "Esta operación necesita internet",
} as const;

/**
 * Clave de `meta` con la tasa congelada al abrir turno (D1, D2). La escribe el
 * arranque del turno (`server/lease.ts`); aca solo se lee. Se reexporta para
 * conservar el punto de importacion del dispatch.
 */
export { RATE_META_KEY };

/** El turno no esta abierto en esta terminal: no hay donde guardar (A1, A4). */
const NO_SESSION_BODY = {
  success: false,
  offline: true,
  code: "NO_SESSION",
  message: "No hay turno abierto en esta terminal: no se puede operar sin internet",
} as const;

export interface OfflineRequestContext {
  driver: SqlDriver;
  /** Path del API tal como llego, con o sin query. */
  path: string;
  method: string;
  /** Cuerpo del request (`data` del proxy). */
  body: unknown;
  /** Query params del request (`params` del proxy). */
  params: Record<string, unknown>;
  /** Agente autenticado (token de next-auth). `pharmacyId` es del turno, no del body. */
  agent: { id: string; pharmacyId: string };
  /** Hora canonica ISO-8601 del request. */
  now: string;
  /**
   * Salida HTTP al backend para las salidas legales de la bandeja (S16, S17).
   * Solo llega cuando la ruta verifico que hay red; sin esto las acciones que
   * necesitan internet responden 503 NEEDS_INTERNET sin tocar la base.
   */
  forwarder?: Forwarder;
  /** Cabeceras del agente (token) para reenviar la nota de credito. */
  headers?: Record<string, string>;
  /** Permisos del agente autenticado (H4). Sin esto las salidas de la bandeja se niegan. */
  permits?: readonly string[];
  /** La ruta ya sondeo el backend; false corta las salidas online. */
  online?: boolean;
}

export interface OfflineResponse {
  status: number;
  body: unknown;
}

/**
 * Resuelve un request offline contra la base local.
 *
 * Nunca lanza por un camino conocido (falta de turno, ruta sin handler, body
 * invalido): devuelve un status y un cuerpo explicito. Lo que si lanza es un estado
 * imposible de la base (un `meta.rate` corrupto, una moneda que no es un numero):
 * eso lo tiene que ver el operador, no esconderse detras de un 200.
 */
export async function handleOfflineRequest(ctx: OfflineRequestContext): Promise<OfflineResponse> {
  const handler = localHandlerFor(ctx.path);

  if (handler === null) {
    return { status: 503, body: NEEDS_INTERNET_BODY };
  }

  // S26/B7/B8: con la base en modo solo lectura o sin espacio en disco no se
  // escribe nada. El rechazo es explicito (codigo + mensaje) antes de tocar la
  // base, y las lecturas no pasan por esta guarda.
  if (handler.write === true) {
    const rechazo = checkWriteAllowed();

    if (rechazo !== null) {
      return {
        status: rechazo.status,
        body: {
          success: false,
          offline: true,
          code: rechazo.code,
          message: rechazo.message,
        },
      };
    }
  }

  const now = canonical(ctx.now);

  try {
    return await ejecutarHandler(ctx, now, handler);
  } catch (error) {
    // B8: si SQLite se queda sin espacio mientras escribe, el cajero recibe el
    // mismo aviso que el chequeo previo. La transaccion ya se revirtio sola: la
    // venta en curso sigue en pantalla y no se guardo nada a medias.
    if (isDiskFullError(error)) {
      return { status: DISK_FULL_STATUS, body: diskFullBody() };
    }

    throw error;
  }
}

async function ejecutarHandler(
  ctx: OfflineRequestContext,
  now: string,
  handler: LocalHandler,
): Promise<OfflineResponse> {
  switch (handler.kind) {
    case "order.created":
      return guardarVenta(ctx, now);
    case "transaccion":
      return guardarTransaccion(ctx, now);
    case "arqueo":
      return guardarArqueo(ctx, now);
    case "z.captura":
      return guardarCapturaZMaquina(ctx, now);
    case "z.report":
      return guardarReporteZ(ctx, now);
    case "z.recapture":
      return recapturarZ(ctx, now);
    case "session":
      return leerSesion(ctx);
    case "catalog":
      return leerCatalogo(ctx);
    case "rate":
      return leerTasa(ctx);
    case "tray.complete":
    case "tray.substitute":
    case "tray.refund":
      return await ejecutarSalidaBandeja(ctx, now, handler.kind);
    case "intent.open":
      return abrirIntencionVenta(ctx, now);
    case "intent.clear":
      return limpiarIntencionVenta(ctx);
    case "intent.link":
      return enlazarIntencionVenta(ctx, now);
    case "intent.discard":
      return descartarIntencionVenta(ctx, now);
    case "fiscal.reserva":
      return reservarControlFiscal(ctx);
  }
}

/** D9: siguiente correlativo POS80 del bloque firmado guardado en el lease. */
function reservarControlFiscal(ctx: OfflineRequestContext): OfflineResponse {
  const resultado = consumeFiscalControl(ctx.driver);
  if (!resultado.ok) {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: resultado.code,
        message: resultado.message,
      },
    };
  }
  return {
    status: 200,
    body: {
      success: true,
      offline: true,
      data: { numeroControl: resultado.numeroControl, serie: resultado.serie },
    },
  };
}

/**
 * Unico punto de entrada de las tres salidas legales de la bandeja (T20).
 *
 * Se deja un solo embudo a proposito: T21 (PIN del agente) y H4 (permisos y
 * turno) envuelven esta funcion y las tres salidas quedan cubiertas sin repetir
 * el control en cada una. Primero el PIN (autentica al agente); recien despues la
 * autorizacion, que mira permisos y turno (el `orderId` viene del body, asi que no
 * alcanza con que la venta exista).
 */
async function ejecutarSalidaBandeja(
  ctx: OfflineRequestContext,
  now: string,
  kind: "tray.complete" | "tray.substitute" | "tray.refund",
): Promise<OfflineResponse> {
  const cuerpo = registro(primerElemento(ctx.body));

  // S18: las tres salidas son acciones sensibles y exigen el PIN del agente.
  // Un unico embudo evita que una salida quede sin el control.
  const pin = cuerpo !== null && typeof cuerpo.pin === "string" ? cuerpo.pin : null;
  const check = requireOfflinePin(ctx.driver, ctx.agent.id, pin, now);

  if (!check.ok) {
    return respuestaDePin(check);
  }

  // H4: con el PIN verificado todavia hay que autorizar la salida concreta.
  const orderId = cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);
  const denegada = autorizarSalidaBandeja(ctx, orderId);

  if (denegada !== null) {
    return denegada;
  }

  switch (kind) {
    case "tray.complete":
      return completarEnBandeja(ctx, now);
    case "tray.substitute":
      return sustituirEnBandeja(ctx, now);
    case "tray.refund":
      return await anularConDevolucion(ctx, now);
  }
}

function respuestaDePin(check: PinCheckResult): OfflineResponse {
  const status =
    check.code === "PIN_REQUIRED" ? 401 : check.code === "PIN_LOCKED" ? 423 : 403;

  return {
    status,
    body: {
      success: false,
      offline: true,
      code: check.code,
      message: check.message ?? "PIN no válido",
      ...(check.attemptsLeft === undefined ? {} : { attemptsLeft: check.attemptsLeft }),
      ...(check.remainingMinutes === undefined
        ? {}
        : { remainingMinutes: check.remainingMinutes }),
      ...(check.lockedUntil === undefined ? {} : { lockedUntil: check.lockedUntil }),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Intencion de venta antes de imprimir (S26 / B2, D11)                */
/* ------------------------------------------------------------------ */

/**
 * Las cuatro rutas de la intencion de venta (B2).
 *
 * El POS imprime el ticket antes de persistir: la intencion se anota antes de
 * imprimir y se limpia cuando la venta se guarda o el cajero cancela. Si queda
 * viva al arrancar, la terminal bloquea ventas nuevas y solo deja resolverla por
 * las dos salidas legales: enlazarla a la venta que lleva ese id o descartarla
 * con un motivo auditado.
 */
function idDeIntencion(ctx: OfflineRequestContext): string | null {
  const cuerpo = registro(primerElemento(ctx.body));

  return cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);
}

function respuestaSinIdIntencion(): OfflineResponse {
  return {
    status: 400,
    body: {
      success: false,
      offline: true,
      code: SALE_INTENT_ID_REQUIRED_CODE,
      message:
        "Falta el id de la orden que se está cobrando: sin eso no se puede anotar la intención de venta.",
    },
  };
}

function respuestaDeIntencion(code: string, message: string, status: number): OfflineResponse {
  return { status, body: { success: false, offline: true, code, message } };
}

/** `intent.open`: anota la intencion ANTES de imprimir (B2, D11). */
function abrirIntencionVenta(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const orderId = idDeIntencion(ctx);

  if (orderId === null) {
    return respuestaSinIdIntencion();
  }

  // La venta ya persistida no necesita intencion (reintento del mismo id tras un
  // corte): si quedo una fila viva de esa orden, se limpia.
  if (getLocalOrder(ctx.driver, orderId) !== null) {
    clearSaleIntent(ctx.driver, orderId);

    return {
      status: 200,
      body: { success: true, offline: true, data: { orderId, alreadyPersisted: true } },
    };
  }

  const pendiente = loadSaleIntent(ctx.driver);

  if (pendiente !== null && pendiente.orderId !== orderId) {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: SALE_INTENT_PENDING_CODE,
        orderId: pendiente.orderId,
        message: mensajeIntencionPendiente(pendiente.orderId),
      },
    };
  }

  const existente = findSaleIntent(ctx.driver, orderId);

  if (existente !== null) {
    return { status: 200, body: { success: true, offline: true, data: { intent: existente } } };
  }

  const intent = recordSaleIntent(ctx.driver, {
    orderId,
    agentId: ctx.agent.id,
    at: now,
  });

  return { status: 201, body: { success: true, offline: true, data: { intent } } };
}

/** `intent.clear`: la venta se guardo o el cajero cancelo antes de imprimir. */
function limpiarIntencionVenta(ctx: OfflineRequestContext): OfflineResponse {
  const orderId = idDeIntencion(ctx);

  if (orderId === null) {
    return respuestaSinIdIntencion();
  }

  const cleared = clearSaleIntent(ctx.driver, orderId);

  return { status: 200, body: { success: true, offline: true, data: { orderId, cleared } } };
}

/** `intent.link`: salida legal 1, enlazar el comprobante con la venta guardada (B2). */
function enlazarIntencionVenta(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const orderId = idDeIntencion(ctx);

  if (orderId === null) {
    return respuestaSinIdIntencion();
  }

  const resultado = linkSaleIntent(ctx.driver, orderId, now);

  if (!resultado.ok) {
    return respuestaDeIntencion(resultado.code, resultado.message, 409);
  }

  return {
    status: 200,
    body: {
      success: true,
      offline: true,
      data: { orderId: resultado.intent.orderId, linked: true },
      message: "El comprobante quedó enlazado a la venta guardada",
    },
  };
}

/** `intent.discard`: salida legal 2, descartar con motivo auditable (B2). */
function descartarIntencionVenta(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const orderId = idDeIntencion(ctx);

  if (orderId === null) {
    return respuestaSinIdIntencion();
  }

  const cuerpo = registro(primerElemento(ctx.body));
  const motivoCrudo = cuerpo?.reason ?? cuerpo?.motivo;
  const reason = typeof motivoCrudo === "string" ? motivoCrudo : "";
  const resultado = discardSaleIntent(ctx.driver, orderId, reason, now);

  if (!resultado.ok) {
    const status = resultado.code === SALE_INTENT_REASON_REQUIRED_CODE ? 400 : 409;

    return respuestaDeIntencion(resultado.code, resultado.message, status);
  }

  return {
    status: 200,
    body: {
      success: true,
      offline: true,
      data: { orderId: resultado.intent.orderId, discarded: true },
      message: "El comprobante pendiente quedó descartado y auditado",
    },
  };
}

/* ------------------------------------------------------------------ */
/* Venta (S2, A5, D12)                                                 */
/* ------------------------------------------------------------------ */

/** `order.created`: la venta cobrada sin red se guarda local y se encola (§3). */
function guardarVenta(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const modelo = registro(primerElemento(ctx.body));

  if (modelo === null) {
    throw new Error("order.created necesita el ModelOrder de la venta en el body");
  }

  const orderId = texto(modelo.id);

  if (orderId === null) {
    // Sin id no hay clave de idempotencia (§7.2): guardarla dejaria una venta que
    // el backend duplicaria al primer reintento.
    return {
      status: 400,
      body: { success: false, offline: true, message: "La orden no trae id" },
    };
  }

  const importesInvalidos = validarImportesVenta(modelo);

  if (importesInvalidos !== null) {
    return importesInvalidos;
  }

  // D12: el doble clic en cobrar vuelve con el mismo id. Se devuelve lo mismo y no
  // se escribe nada: ni segunda orden, ni doble descuento de stock.
  const yaGuardada = getLocalOrder(ctx.driver, orderId);

  if (yaGuardada !== null) {
    // E6: si la venta ya guardada entró con un lote vencido, el reintento del POS
    // vuelve a recibir el mismo aviso sanitario (nunca se pierde por un doble clic).
    const incidentesPrevia = yaGuardada.expiredLot
      ? evaluarLotesVencidos(
          ctx.driver,
          yaGuardada.items.map((item) => ({
            productId: item.productId,
            lote: item.lote,
            qty: item.qty,
            price: item.price,
            total: item.total,
          })),
          now,
        )
      : [];

    return ventaGuardada(orderId, incidentesPrevia);
  }

  // C2: con el turno pendiente de cierre no se vende mas. El rechazo es
  // explicito y no escribe nada: solo queda sincronizar y reintentar el cierre.
  if (loadPendingClose(ctx.driver) !== null) {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: CIERRE_PENDIENTE_CODE,
        message: CIERRE_PENDIENTE_MESSAGE,
      },
    };
  }

  // S26/B2: mientras haya un comprobante impreso sin venta registrada no se cobra
  // otra venta. Cobrar la MISMA orden de la intencion si vale: es la venta que
  // quedo a medias, y al persistirse limpia la intencion (mas abajo, en la misma
  // transaccion).
  const intencionPendiente = loadSaleIntent(ctx.driver);

  if (intencionPendiente !== null && intencionPendiente.orderId !== orderId) {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: SALE_INTENT_PENDING_CODE,
        orderId: intencionPendiente.orderId,
        message: mensajeIntencionPendiente(intencionPendiente.orderId),
      },
    };
  }

  // D4: una venta a crédito no se puede verificar sin red (el límite vive en el
  // backend). Se rechaza antes de escribir una sola fila.
  if (tienePagoACredito(modelo)) {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: "CREDIT_NEEDS_INTERNET",
        message:
          "La venta a crédito necesita internet: el límite de crédito no se puede verificar sin conexión.",
      },
    };
  }

  // D3/S18: un descuento por encima del limite offline exige el PIN propio del
  // agente, verificado contra su verificador cacheado. Se comprueba ANTES de
  // escribir una sola fila: el rechazo no deja venta, ni stock, ni caja, ni outbox.
  const rechazoDescuento = evaluarDescuento(ctx, modelo, now);

  if (rechazoDescuento !== null) {
    return rechazoDescuento;
  }

  const sesionCajaId = sesionDe(ctx, modelo);

  if (sesionCajaId === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const lineas = leerLineas(ctx.driver, modelo);
  const compuerta = evaluarCompuertasVenta(ctx, modelo, lineas, sesionCajaId, now);

  if ("response" in compuerta) {
    return compuerta.response;
  }

  // E6: lote vencido detectado con la fecha LOCAL del equipo. La venta NO se
  // bloquea (la dispensación ya ocurrió y ocultarla es peor): se aplica con
  // bandera de incidente sanitario, aviso explícito al cajero y la marca
  // persistida en la orden.
  const incidentes = evaluarLotesVencidos(ctx.driver, lineas, now);

  const orden = leerOrden(
    ctx,
    modelo,
    orderId,
    sesionCajaId,
    now,
    lineas,
    compuerta.negativeStock,
    incidentes.length > 0,
  );

  // A5/B1: la venta y su lugar en la cola se guardan juntos o no se guarda nada.
  ctx.driver.transaction(() => {
    createLocalOrder(ctx.driver, orden);

    // S26/B2: la venta se persistio: la intencion dejo de estar pendiente. Va en
    // la MISMA transaccion para que un corte no deje venta guardada con la
    // intencion viva (o al reves).
    clearSaleIntent(ctx.driver, orderId);

    enqueue(ctx.driver, {
      kind: "order.created",
      entityId: orderId,
      // El body exacto para reenviar al backend, con su turno: la cola tiene que
      // poder reproducir la operacion sin volver a mirar el request. Usa el
      // mismo cuerpo normalizado que quedo en `order_local.payload_json` (tasa
      // congelada D1/D2 y los mismos totales), no el ModelOrder crudo.
      payload: { sesionCajaId, order: orden.payload },
      idempotencyKey: orderId,
      now,
    });
  });

  return ventaGuardada(orderId, incidentes);
}

/** Incidente sanitario de una venta con lote vencido (E6). */
interface IncidenteSanitario {
  code: "EXPIRED_LOT";
  productId: string;
  name: string;
  lote: string;
  vencimiento: string;
  message: string;
}

function ventaGuardada(
  orderId: string,
  incidentes: readonly IncidenteSanitario[] = [],
): OfflineResponse {
  const base = {
    success: true,
    offline: true,
    orderId,
    // S25/A5: la forma online identifica la orden por `id`; el camino local
    // viaja con las dos claves para que el POS lea la venta guardada igual.
    id: orderId,
    message: "guardada local",
  };

  // Sin incidente sanitario la respuesta es exactamente la de siempre: el POS no
  // cambia de comportamiento para el 99 % de las ventas.
  if (incidentes.length === 0) {
    return { status: 201, body: base };
  }

  return {
    status: 201,
    body: {
      ...base,
      message: mensajeIncidenteSanitario(incidentes),
      sanitaryIncident: true,
      warnings: incidentes.map((incidente) => ({
        code: incidente.code,
        productId: incidente.productId,
        name: incidente.name,
        lote: incidente.lote,
        vencimiento: incidente.vencimiento,
        message: incidente.message,
      })),
    },
  };
}

function mensajeIncidenteSanitario(incidentes: readonly IncidenteSanitario[]): string {
  const detalle = incidentes
    .map(
      (incidente) =>
        `${incidente.name} (lote ${incidente.lote === "" ? "sin lote" : incidente.lote}, vence ${incidente.vencimiento})`,
    )
    .join("; ");

  return `guardada local. AVISO SANITARIO: se vendió un lote vencido — ${detalle}. La venta queda registrada como incidente sanitario.`;
}

/**
 * E6: lotes vencidos según la fecha LOCAL del equipo. Devuelve un incidente por
 * producto/lote vencido; nunca bloquea la venta y nunca marca un lote sin fecha.
 */
function evaluarLotesVencidos(
  driver: OfflineRequestContext["driver"],
  lineas: readonly LineaVenta[],
  now: string,
): IncidenteSanitario[] {
  const hoy = fechaLocalDe(now);

  if (hoy === null) {
    return [];
  }

  const incidentes: IncidenteSanitario[] = [];
  const vistos = new Set<string>();

  for (const linea of lineas) {
    const fila = findByProductId(driver, linea.productId).find(
      (candidata) => candidata.lote === linea.lote,
    );

    if (fila === undefined) {
      continue;
    }

    // Sin fecha conocida no se marca nada: “sin dato” no es “vencido”.
    const vencimiento = fila.vencimiento;

    if (vencimiento === null || vencimiento >= hoy) {
      continue;
    }

    const clave = `${linea.productId}\u0000${linea.lote}\u0000${vencimiento}`;

    if (vistos.has(clave)) {
      continue;
    }

    vistos.add(clave);
    const ubicacion = linea.lote === "" ? "sin lote" : `lote ${linea.lote}`;
    incidentes.push({
      code: "EXPIRED_LOT",
      productId: linea.productId,
      name: fila.name,
      lote: linea.lote,
      vencimiento,
      message: `El lote de ${fila.name} (${ubicacion}) está vencido desde el ${vencimiento}: la venta se registra como incidente sanitario.`,
    });
  }

  return incidentes;
}

/** Fecha local `YYYY-MM-DD` del reloj del equipo; `null` si el reloj es ilegible. */
function fechaLocalDe(iso: string): string | null {
  const fecha = new Date(iso);

  if (Number.isNaN(fecha.getTime())) {
    return null;
  }

  const y = fecha.getFullYear();
  const m = String(fecha.getMonth() + 1).padStart(2, "0");
  const d = String(fecha.getDate()).padStart(2, "0");

  return `${y}-${m}-${d}`;
}

/** Rechaza totales, precios o pagos negativos antes de tocar SQLite. */
function validarImportesVenta(modelo: Record<string, unknown>): OfflineResponse | null {
  const rechazo = (detalle: string): OfflineResponse => ({
    status: 400,
    body: {
      success: false,
      offline: true,
      code: "INVALID_AMOUNT",
      message: `La venta tiene un importe inválido: ${detalle}.`,
    },
  });

  const total = numeroFinito(modelo.totalreal);
  if (total === null || total < 0) return rechazo("totalreal negativo o inválido");

  const lineas = Array.isArray(modelo.medications) ? modelo.medications : [];
  for (const cruda of lineas) {
    const linea = registro(cruda);
    if (linea === null) continue;
    const precio = numeroFinito(linea.price);
    if (precio === null || precio < 0) return rechazo("una línea tiene precio negativo");
    if (linea.total !== undefined && linea.total !== null) {
      const totalLinea = numeroFinito(linea.total);
      if (totalLinea === null || totalLinea < 0) return rechazo("una línea tiene total negativo");
    }
  }

  const pagos = Array.isArray(modelo.payments) ? modelo.payments : [];
  for (const crudo of pagos) {
    const pago = registro(crudo);
    if (pago === null) continue;
    const monto = numeroFinito(pago.amount ?? pago.monto);
    if (monto === null || monto < 0) return rechazo("un pago tiene monto negativo");
  }

  return null;
}

/** Copia el modelo sin los campos de PIN que solo consume el gate local. */
function sinCamposDePin(modelo: Record<string, unknown>): Record<string, unknown> {
  const copia = { ...modelo };
  delete copia.pin;
  delete copia.supervisorPin;
  delete copia.supervisor_pin;
  return copia;
}

/**
 * ModelOrder del POS -> venta local.
 *
 * El mapeo de dinero lo dicta el schema (§5.1): la orden viaja en unidades mayores
 * y se guarda en centimos.
 */
function leerOrden(
  ctx: OfflineRequestContext,
  modelo: Record<string, unknown>,
  orderId: string,
  sesionCajaId: string,
  now: string,
  lineas: LocalOrderInput["items"],
  negativeStock: boolean,
  expiredLot: boolean,
): LocalOrderInput {
  const tasaCongelada = tasaCongeladaDe(ctx.driver);
  // D1/D2: si la tasa del POS cambio a mitad de turno manda la congelada. Pero
  // un ajuste MANUAL del cajero (rateManual, desde el toggle API/MANUAL) es una
  // decision explicita y manda sobre la congelada: si no, el ticket cobrado con
  // la tasa manual y la orden que se registra quedarian con tasas distintas.
  const tasaManual = modelo.rateManual === true || modelo.rateSource === "manual";
  const tasa = tasaManual ? tasaDe(modelo.rate) : (tasaCongelada ?? tasaDe(modelo.rate));
  const deviceTime = texto(modelo.date) ?? now;
  // El body que viaja al backend lleva la misma tasa con la que se cobro local.
  // El PIN del agente nunca se guarda ni se reenvia: es una credencial que solo
  // valida el gate local.
  const modeloLimpio = sinCamposDePin(modelo);
  const payload =
    tasaManual || tasaCongelada === null
      ? modeloLimpio
      : { ...modeloLimpio, rate: Number(tasaCongelada) };

  return {
    id: orderId,
    sesionCajaId,
    // El agente que cobro es el autenticado; el body lo repite y manda si viene.
    agentId: texto(modelo.idAgent) ?? ctx.agent.id,
    total: aCentimos(numeroDe(modelo.totalreal, "totalreal")),
    // `totalreal` es el subtotal en dolares (el POS cobra en divisa y convierte con
    // la tasa congelada).
    currency: texto(modelo.currency) ?? "USD",
    rate: tasa,
    items: lineas,
    payments: leerPagos(modelo, tasa),
    status: "pending",
    negativeStock,
    expiredLot,
    payload,
    fiscalNumeroControl: texto(modelo.numeroControlInterno),
    fiscalSerie: texto(modelo.serieFiscal),
    deviceTime,
    createdAt: now,
  };
}

/* ------------------------------------------------------------------ */
/* Compuertas de venta offline (S23, D4, D7, E1, E7, R12)              */
/* ------------------------------------------------------------------ */

interface LineaVenta {
  productId: string;
  lote: string;
  qty: number;
  price: number;
  total: number;
}

interface CompuertaLinea {
  productId: string;
  lote: string;
  /** Stock efectivo disponible antes de esta linea (ya descuenta lineas previas). */
  stock: number;
  /** Stock que quedaria despues de la linea; negativo = venta en negativo. */
  restante: number;
  gate: ReturnType<typeof sellGate>;
}

/** Modelo de venta con los pagos y sus metodos ya normalizados. */
function tienePagoACredito(modelo: Record<string, unknown>): boolean {
  const crudos = Array.isArray(modelo.payments) ? modelo.payments : [];

  for (const crudo of crudos) {
    const pago = registro(crudo);

    if (pago === null) {
      continue;
    }

    const metodo = texto(pago.method ?? pago.metodo);

    if (metodo !== null && esMetodoCredito(metodo)) {
      return true;
    }
  }

  return false;
}

function esMetodoCredito(metodo: string): boolean {
  const normalizado = metodo
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  return normalizado === "credit" || normalizado === "credito";
}

/**
 * Aplica `sellGate` linea por linea con el stock efectivo local y, si la venta
 * entra con stock <= 0, el tope anti abuso del turno con `negativeStockGuard`.
 * No escribe nada: si devuelve una respuesta, la venta no se guarda.
 */
function evaluarCompuertasVenta(
  ctx: OfflineRequestContext,
  modelo: Record<string, unknown>,
  lineas: readonly LineaVenta[],
  sesionCajaId: string,
  now: string,
): { response: OfflineResponse } | { negativeStock: boolean } {
  const confirmStockZero =
    modelo.confirmStockZero === true || modelo.confirm_stock_zero === true;
  const comprobaciones: CompuertaLinea[] = [];
  const consumido = new Map<string, number>();

  for (const linea of lineas) {
    const filas = findByProductId(ctx.driver, linea.productId);
    const isControlled = filas.some((fila) => fila.controlled === true);
    // D8: sin fila en product_cache no es "hay 0", es "no se": NaN hace que
    // sellGate devuelva catalog_missing y la venta se rechace antes de escribir.
    const stockBase =
      filas.length === 0 ? Number.NaN : effectiveStock(ctx.driver, linea.productId, linea.lote);
    const clave = `${linea.productId}\u0000${linea.lote}`;
    const usado = consumido.get(clave) ?? 0;
    const disponible = Number.isFinite(stockBase) ? stockBase - usado : Number.NaN;
    const restante = Number.isFinite(disponible) ? disponible - linea.qty : Number.NaN;
    const gate = sellGate({
      isControlled,
      effectiveStock: disponible,
      quantity: linea.qty,
      offline: true,
      zeroConfirmed: confirmStockZero,
    });

    if (Number.isFinite(stockBase)) {
      consumido.set(clave, usado + linea.qty);
    }

    comprobaciones.push({
      productId: linea.productId,
      lote: linea.lote,
      stock: disponible,
      restante,
      gate,
    });
  }

  const controlada = comprobaciones.find(
    (item) => item.gate.reason === "controlled_without_stock",
  );

  if (controlada !== undefined) {
    return {
      response: {
        status: 409,
        body: {
          success: false,
          offline: true,
          code: "CONTROLLED_WITHOUT_STOCK",
          reason: "controlled_without_stock",
          message: `No se puede vender el producto controlado ${controlada.productId}: no tiene stock disponible y su libro no admite inventario negativo.`,
          productId: controlada.productId,
          lote: controlada.lote,
        },
      },
    };
  }

  const sinConfirmacion = comprobaciones.find(
    (item) => item.gate.reason === "needs_zero_confirmation",
  );

  if (sinConfirmacion !== undefined) {
    const ubicacion =
      sinConfirmacion.lote === "" ? "" : ` (lote ${sinConfirmacion.lote})`;

    return {
      response: {
        status: 409,
        body: {
          success: false,
          offline: true,
          code: "STOCK_ZERO_CONFIRMATION_REQUIRED",
          reason: "needs_zero_confirmation",
          requiresConfirmation: true,
          message: `El producto ${sinConfirmacion.productId}${ubicacion} no tiene stock efectivo disponible: confirma explícitamente la venta sin stock para continuar.`,
          productId: sinConfirmacion.productId,
          lote: sinConfirmacion.lote,
        },
      },
    };
  }

  const sinCatalogo = comprobaciones.find(
    (item) => item.gate.reason === "catalog_missing",
  );

  if (sinCatalogo !== undefined) {
    return {
      response: {
        status: 409,
        body: {
          success: false,
          offline: true,
          code: "CATALOG_MISSING",
          reason: "catalog_missing",
          message: `No hay datos de catálogo local para ${sinCatalogo.productId}: busca y refresca el producto antes de venderlo.`,
          productId: sinCatalogo.productId,
          lote: sinCatalogo.lote,
        },
      },
    };
  }

  const negativeStock = comprobaciones.some(
    (item) => Number.isFinite(item.restante) && item.restante < 0,
  );

  if (!negativeStock) {
    return { negativeStock: false };
  }

  return evaluarTopeNegativos(ctx, modelo, sesionCajaId, now);
}

/**
 * Tope anti abuso del turno: 3 ventas negativas o 15 % del turno. La primera
 * venta negativa confirmada no es un patrón de abuso por sí sola; a partir de
 * ahí manda `negativeStockGuard`, y solo una aprobación emitida por
 * `requireOfflinePin` levanta el tope (nunca un booleano).
 */
function evaluarTopeNegativos(
  ctx: OfflineRequestContext,
  modelo: Record<string, unknown>,
  sesionCajaId: string,
  now: string,
): { response: OfflineResponse } | { negativeStock: boolean } {
  const total = ctx.driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM order_local WHERE sesion_caja_id = ?",
    [sesionCajaId],
  );
  const negativas = ctx.driver.get<{ total: number }>(
    "SELECT count(*) AS total FROM order_local WHERE sesion_caja_id = ? AND negative_stock = 1",
    [sesionCajaId],
  );
  const priorTotal = total?.total ?? 0;
  const priorNegatives = negativas?.total ?? 0;

  if (priorNegatives === 0) {
    return { negativeStock: true };
  }

  const entrada = {
    negativesInTurn: priorNegatives + 1,
    totalSalesInTurn: priorTotal + 1,
  };
  const guard = negativeStockGuard(entrada);

  if (!guard.blocked) {
    return { negativeStock: true };
  }

  const pin = pinDeSupervisor(modelo);

  if (pin === null) {
    return { response: respuestaDeTope(guard) };
  }

  const check = requireOfflinePin(ctx.driver, ctx.agent.id, pin, now);

  if (!check.ok) {
    return { response: respuestaDePin(check) };
  }

  const conAprobacion = negativeStockGuard({
    ...entrada,
    supervisorApproved: check.approval,
  });

  if (conAprobacion.blocked) {
    return { response: respuestaDeTope(conAprobacion) };
  }

  return { negativeStock: true };
}

/**
 * Compuerta del descuento offline (D3, S18).
 *
 * `assessOrderDiscount` calcula el porcentaje sobre el subtotal sin descuento;
 * si supera el limite, la unica salida es el PIN valido del agente que
 * `requireOfflinePin` convierte en una aprobacion de supervisor con su marca
 * interna (nunca un booleano ni un campo del body).
 */
function evaluarDescuento(
  ctx: OfflineRequestContext,
  modelo: Record<string, unknown>,
  now: string,
): OfflineResponse | null {
  const crudas = Array.isArray(modelo.medications) ? modelo.medications : [];
  const lineas = crudas
    .map((cruda) => registro(cruda))
    .filter((linea): linea is Record<string, unknown> => linea !== null)
    .map((linea) => ({
      price: numeroFinito(linea.price) ?? 0,
      quantity: numeroFinito(linea.quantity ?? linea.qty) ?? 0,
      discount: numeroFinito(linea.discount),
    }));
  const evaluacion = assessOrderDiscount(lineas);

  if (!evaluacion.exceeded) {
    return null;
  }

  const rechazo = (): OfflineResponse => ({
    status: 409,
    body: {
      success: false,
      offline: true,
      code: DISCOUNT_LIMIT_EXCEEDED_CODE,
      requiresSupervisorPin: true,
      discountPercent: Math.round(evaluacion.discountPercent * 100) / 100,
      limitPercent: evaluacion.limitPercent,
      message: discountLimitMessage(evaluacion),
    },
  });

  const pin = pinDeSupervisor(modelo);

  if (pin === null) {
    return rechazo();
  }

  const check = requireOfflinePin(ctx.driver, ctx.agent.id, pin, now);

  if (!check.ok) {
    return respuestaDePin(check);
  }

  // Solo la aprobacion acuñada por el gate de PIN levanta el limite: un booleano
  // o un objeto plano en el body no pasan esta marca.
  if (!isSupervisorApproval(check.approval)) {
    return rechazo();
  }

  return null;
}

/**
 * Lee el PIN del cuerpo del pedido. Acepta los nombres historicos
 * `supervisorPin`/`supervisor_pin` (y `pin`) para no romper al cliente: la
 * credencial que se valida es el PIN propio del agente.
 */
function pinDeSupervisor(modelo: Record<string, unknown>): string | null {
  return (
    texto(modelo.supervisorPin) ??
    texto(modelo.supervisor_pin) ??
    texto(modelo.pin)
  );
}

function respuestaDeTope(guard: {
  reason: "ok" | "max_negatives" | "max_ratio" | "supervisor_override";
  message?: string;
}): OfflineResponse {
  return {
    status: 409,
    body: {
      success: false,
      offline: true,
      code: "NEGATIVE_STOCK_LIMIT",
      reason: guard.reason,
      requiresSupervisorPin: true,
      message: guard.message ?? NEGATIVE_STOCK_LIMIT_MESSAGE,
    },
  };
}

function tasaCongeladaDe(driver: SqlDriver): string | null {
  const crudo = getMeta(driver, RATE_META_KEY);

  if (crudo === null) {
    return null;
  }

  return tasaDe(crudo);
}

/**
 * Lineas del carrito -> movimientos de stock locales.
 *
 * La identidad del producto se resuelve contra el cache: `product_cache` esta
 * keyed por `(product_id, lote)` y el stock efectivo se calcula sobre esa clave
 * (§6.1). Una linea que solo trae codigo de barra se ata al producto/lote del
 * cache; si el codigo no esta cacheado (D8) se usa el codigo normalizado como
 * identificador, porque la venta ya se cobro y perderla es peor.
 */
function leerLineas(driver: SqlDriver, modelo: Record<string, unknown>): LineaVenta[] {
  const crudas = Array.isArray(modelo.medications) ? modelo.medications : [];

  if (crudas.length === 0) {
    throw new Error("la orden no trae lineas: no hay nada que descontar");
  }

  return crudas.map((cruda) => {
    const linea = registro(cruda);

    if (linea === null) {
      throw new Error("una linea de la orden no es un objeto");
    }

    const qty = numeroEntero(linea.quantity ?? linea.qty, "quantity de la linea");

    if (qty <= 0) {
      throw new Error(`la cantidad de la linea tiene que ser positiva, llego ${qty}`);
    }

    const price = aCentimos(numeroDe(linea.price, "price de la linea"));
    const lote = texto(linea.lote) ?? "";
    const producto = resolverProducto(driver, linea, lote);
    const total = linea.total === undefined || linea.total === null
      ? qty * price
      : aCentimos(numeroDe(linea.total, "total de la linea"));

    return { productId: producto.productId, lote: producto.lote, qty, price, total };
  });
}

function resolverProducto(
  driver: SqlDriver,
  linea: Record<string, unknown>,
  lotePedido: string,
): { productId: string; lote: string } {
  // Un `productId` explicito manda: es el que el POS resuelve al escanear.
  const explicito = texto(linea.productId) ?? texto(linea.product_id);

  if (explicito !== null) {
    return { productId: explicito, lote: lotePedido };
  }

  const barCode = normalizeBarcode(linea.barCode ?? linea.barcode);
  const cacheado = barCode === "" ? null : lotesDelCache(driver, barCode, lotePedido);

  if (cacheado !== null) {
    return { productId: cacheado.productId, lote: lotePedido === "" ? cacheado.lote : lotePedido };
  }

  const productId = barCode !== "" ? barCode : texto(linea.name);

  if (productId === null) {
    throw new Error("una linea de la orden no trae ni producto ni codigo de barra");
  }

  return { productId, lote: lotePedido };
}

/** Lote del cache que corresponde a la linea: el pedido, o el primero por lote. */
function lotesDelCache(
  driver: SqlDriver,
  barCode: string,
  lotePedido: string,
): { productId: string; lote: string } | null {
  const filas = findByBarcode(driver, barCode);

  if (filas.length === 0) {
    return null;
  }

  const elegida = lotePedido === "" ? filas[0] : filas.find((fila) => fila.lote === lotePedido) ?? filas[0];

  return { productId: elegida.productId, lote: elegida.lote };
}

/**
 * Pagos del cobro -> libro de caja.
 *
 * `monto_ves` de un pago en divisa se calcula con la tasa CONGELADA de la orden,
 * no con una tas nueva (D1, D2): si el cambio se movio durante el turno, el arqueo
 * tiene que seguir cuadrando con lo que se cobro.
 */
function leerPagos(modelo: Record<string, unknown>, tasa: string): LocalOrderInput["payments"] {
  const crudos = Array.isArray(modelo.payments) ? modelo.payments : [];

  return crudos.map((crudo) => {
    const pago = registro(crudo);

    if (pago === null) {
      throw new Error("un pago de la orden no es un objeto");
    }

    const metodo = requerirTexto(pago.method ?? pago.metodo, "metodo del pago");
    const moneda = monedaDePago(metodo, pago.currency, pago.moneda);
    const montoMayor = numeroDe(pago.amount ?? pago.monto, "monto del pago");
    const montoOriginal = aCentimos(montoMayor);

    return {
      metodo,
      moneda,
      montoOriginal,
      montoVes: esVes(moneda) ? montoOriginal : aCentimos(montoMayor * numeroDe(tasa, "tasa")),
      tasa,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Salidas legales de la bandeja (S16, S17, D5, D6)                    */
/* ------------------------------------------------------------------ */

/** Las tres salidas exigen red: reenviar la orden o emitir la nota de credito. */
function sinRedParaSalida(ctx: OfflineRequestContext): OfflineResponse | null {
  if (ctx.forwarder === undefined || ctx.online === false) {
    return { status: 503, body: NEEDS_INTERNET_BODY };
  }

  return null;
}

/** H4: solo un supervisor del turno abierto saca una venta de la bandeja. */
const SIN_AUTORIZACION =
  "No puedes resolver esta venta: no pertenece a tu turno abierto o no tienes permiso de supervisor.";

/**
 * Autoriza una salida de la bandeja: la venta tiene que ser del turno abierto en
 * esta terminal y quien llama tiene que tener un permiso de bandeja.
 *
 * Un contexto sin permisos se niega, nunca se concede por defecto; el mensaje es
 * el mismo para "no existe" y "es de otro turno", asi no filtra datos.
 */
function autorizarSalidaBandeja(
  ctx: OfflineRequestContext,
  orderId: string | null,
): OfflineResponse | null {
  const denegada = () => respuestaDeSalida(403, { message: SIN_AUTORIZACION });

  if (!canOpenTray(ctx.permits)) {
    return denegada();
  }

  if (orderId === null) {
    return null;
  }

  const sesionActiva = sesionDelLease(ctx.driver);
  const orden = getLocalOrder(ctx.driver, orderId);

  if (orden === null || sesionActiva === null || orden.sesionCajaId !== sesionActiva) {
    return denegada();
  }

  return null;
}

function respuestaDeSalida(
  status: number,
  body: Record<string, unknown>,
): OfflineResponse {
  return { status, body: { success: status >= 200 && status < 300, offline: true, ...body } };
}

function mensajeDeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `tray.complete`: rearma la orden en conflicto para reenviar la MISMA venta (S16). */
function completarEnBandeja(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const faltaRed = sinRedParaSalida(ctx);

  if (faltaRed !== null) {
    return faltaRed;
  }

  const cuerpo = registro(primerElemento(ctx.body));
  const orderId = cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);

  if (orderId === null) {
    return respuestaDeSalida(400, { message: "Falta el id de la orden a completar" });
  }

  try {
    const orden = completarVenta(ctx.driver, orderId, now);
    return respuestaDeSalida(200, {
      data: { orderId: orden.id, status: orden.status },
      message: "La venta quedó lista para reenviarse",
    });
  } catch (error) {
    return respuestaDeSalida(409, { message: mensajeDeError(error) });
  }
}

/** `tray.substitute`: cambia una linea por otra del cache y rearma la venta (S17). */
function sustituirEnBandeja(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const faltaRed = sinRedParaSalida(ctx);

  if (faltaRed !== null) {
    return faltaRed;
  }

  const cuerpo = registro(primerElemento(ctx.body));
  const orderId = cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);
  const from = cuerpo === null ? null : registro(cuerpo.from ?? cuerpo.original ?? cuerpo.reemplazar);
  const to = cuerpo === null ? null : registro(cuerpo.to ?? cuerpo.nueva ?? cuerpo.reemplazo);

  if (orderId === null || from === null || to === null) {
    return respuestaDeSalida(400, {
      message: "Falta la orden, la línea original o el producto de reemplazo",
    });
  }

  const fromProductId = texto(from.productId ?? from.product_id);
  const toProductId = texto(to.productId ?? to.product_id);
  const qty = to.qty ?? to.quantity;

  if (fromProductId === null || toProductId === null || typeof qty !== "number") {
    return respuestaDeSalida(400, {
      message: "La sustitución necesita producto original, producto nuevo y cantidad",
    });
  }

  try {
    const orden = sustituirLinea(ctx.driver, {
      orderId,
      from: { productId: fromProductId, lote: texto(from.lote) ?? "" },
      to: { productId: toProductId, lote: texto(to.lote) ?? "", qty },
      now,
    });

    return respuestaDeSalida(200, {
      data: { orderId: orden.id, status: orden.status, total: orden.total },
      message: "La venta quedó sustituida y lista para reenviarse",
    });
  } catch (error) {
    return respuestaDeSalida(409, { message: mensajeDeError(error) });
  }
}

/**
 * `tray.refund`: emite la nota de credito contra el backend y encola la
 * devolucion como solicitud (D5, D6). Nunca aplica la devolucion en local.
 *
 * La factura se busca por el numero de control que trajo el comprobante fisico:
 * el id de la factura lo asigna el backend al sincronizar la venta, asi que el
 * POS no lo puede conocer de antemano. Con el id se lee el detalle (lineas,
 * pagos) para armar el DTO exacto de `POST /admin/notas-credito`.
 */
// Claves de devolucion con la nota de credito en vuelo en ESTE proceso: una
// segunda llamada simultanea responde "ya encolada" mientras la primera hace el
// POST, pero una reserva blocked huerfana (proceso caido) si se reintenta.
const devolucionesEnVuelo = new Set<string>();

async function anularConDevolucion(
  ctx: OfflineRequestContext,
  now: string,
): Promise<OfflineResponse> {
  const cuerpo = registro(primerElemento(ctx.body));
  const orderId = cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);
  const clave = orderId === null ? null : `devolucion:${orderId}`;

  if (clave !== null && devolucionesEnVuelo.has(clave)) {
    const fila = ctx.driver.get<{ seq: number }>(
      "SELECT seq FROM outbox WHERE idempotency_key = ?",
      [clave],
    );

    return respuestaDeSalida(200, {
      data: { orderId, outboxSeq: fila?.seq ?? 0, alreadyRequested: true },
      message: "La devolución ya estaba encolada",
    });
  }

  if (clave !== null) {
    devolucionesEnVuelo.add(clave);
  }

  try {
    return await anularConDevolucionEnCurso(ctx, now);
  } finally {
    if (clave !== null) {
      devolucionesEnVuelo.delete(clave);
    }
  }
}

async function anularConDevolucionEnCurso(
  ctx: OfflineRequestContext,
  now: string,
): Promise<OfflineResponse> {
  const faltaRed = sinRedParaSalida(ctx);

  if (faltaRed !== null) {
    return faltaRed;
  }

  const cuerpo = registro(primerElemento(ctx.body));
  const orderId = cuerpo === null ? null : texto(cuerpo.orderId ?? cuerpo.order_id);

  if (orderId === null) {
    return respuestaDeSalida(400, { message: "Falta el id de la orden a anular" });
  }

  const orden = getLocalOrder(ctx.driver, orderId);

  if (orden === null) {
    return respuestaDeSalida(404, { message: `la venta ${orderId} no existe` });
  }

  // T27/S24: tras la nota de credito la orden queda en su estado terminal
  // `refunded`; un reintento del mismo clic tiene que seguir siendo idempotente
  // y devolver la devolucion ya encolada, no un 409 de "estado actual refunded".
  const clave = `devolucion:${orderId}`;
  const yaEncolada = ctx.driver.get<{ seq: number; state: string }>(
    "SELECT seq, state FROM outbox WHERE idempotency_key = ?",
    [clave],
  );

  // Una reserva `blocked` que sobrevivio a un corte durante el POST no es una
  // devolucion encolada: hay que retomar el POST con su mismo numero_control.
  if (yaEncolada !== undefined && yaEncolada.state !== "blocked") {
    return respuestaDeSalida(200, {
      data: { orderId, outboxSeq: yaEncolada.seq, alreadyRequested: true },
      message: "La devolución ya estaba encolada",
    });
  }

  if (!hasFiscalReceipt(orden)) {
    return respuestaDeSalida(409, {
      message:
        "La venta no tiene comprobante fiscal: no hay factura que anular; usa Completar o Sustituir.",
    });
  }

  if (orden.status !== "conflict" && orden.status !== "rejected") {
    return respuestaDeSalida(409, {
      message: `Solo se puede anular una venta en conflicto o rechazada (estado actual: ${orden.status})`,
    });
  }

  const lease = loadLease(ctx.driver);
  const pharmacyId = texto(lease?.pharmacyId) ?? texto(ctx.agent.pharmacyId) ?? "";
  const numeroControl = texto(orden.fiscalNumeroControl);
  const serieFiscal = texto(orden.fiscalSerie);

  const paramsFacturas: Record<string, unknown> = { pharmacy_id: pharmacyId };

  if (numeroControl !== null) {
    paramsFacturas.numero_control = numeroControl;
  }

  const listado = await reenviarAlBackend(ctx, {
    url: "/admin/facturas",
    method: "GET",
    params: paramsFacturas,
  });

  if (!listado.ok) {
    return { status: 503, body: NEEDS_INTERNET_BODY };
  }

  if (listado.status < 200 || listado.status >= 300) {
    return respuestaDeSalida(listado.status >= 500 ? 502 : 409, {
      message:
        mensajeDelBackend(listado.body) ??
        `El servidor rechazó la búsqueda de la factura (HTTP ${listado.status})`,
    });
  }

  const factura = buscarFactura(listado.body, {
    numeroControl,
    serieFiscal,
    sesionCajaId: orden.sesionCajaId,
  });

  if (factura === null) {
    return respuestaDeSalida(409, {
      message: `No se encontró la factura de la venta ${orderId} en el servidor: primero completa la venta y vuelve a intentar.`,
    });
  }

  const facturaId = texto(factura.id ?? factura._id);

  if (facturaId === null) {
    return respuestaDeSalida(409, {
      message: "La factura encontrada no trae id: no se puede emitir la nota de crédito",
    });
  }

  const detalleRes = await reenviarAlBackend(ctx, {
    url: `/admin/facturas/${encodeURIComponent(facturaId)}`,
    method: "GET",
  });

  if (!detalleRes.ok) {
    return { status: 503, body: NEEDS_INTERNET_BODY };
  }

  if (detalleRes.status < 200 || detalleRes.status >= 300) {
    return respuestaDeSalida(detalleRes.status >= 500 ? 502 : 409, {
      message:
        mensajeDelBackend(detalleRes.body) ??
        `El servidor rechazó el detalle de la factura (HTTP ${detalleRes.status})`,
    });
  }

  const detalle = cuerpoDeDetalle(detalleRes.body);
  const facturaDetalle = detalle === null ? null : registro(detalle.factura);
  const datosFactura = facturaDetalle ?? factura;
  const detallesFactura = detalle === null || !Array.isArray(detalle.detalles) ? [] : detalle.detalles;
  const transacciones = detalle === null || !Array.isArray(detalle.transacciones) ? [] : detalle.transacciones;
  const detallesNc = construirDetallesNc(detallesFactura);

  if (detallesNc === null) {
    return respuestaDeSalida(409, {
      message: "La factura no tiene líneas válidas para emitir la nota de crédito",
    });
  }

  const metodoPago = resolveNotaCreditoPaymentMethod(transacciones as Array<Record<string, unknown>>);

  if (metodoPago === null) {
    return respuestaDeSalida(409, {
      message:
        "No se pudo determinar el método de pago de la factura: no se emitió la nota de crédito para no descuadrar la caja.",
    });
  }

  const totalVes = numeroFinito(
    datosFactura.total_ves ?? datosFactura.totalVes ?? factura.total_ves,
  );
  const tasa = numeroFinito(
    datosFactura.tasa_cambio ?? datosFactura.tasaCambio ?? factura.tasa_cambio,
  ) ?? numeroFinito(orden.rate);

  if (totalVes === null || totalVes <= 0) {
    return respuestaDeSalida(409, {
      message: "La factura no trae un total válido para emitir la nota de crédito",
    });
  }

  if (tasa === null || tasa <= 0) {
    return respuestaDeSalida(409, {
      message: "La factura no trae una tasa de cambio válida para emitir la nota de crédito",
    });
  }

  const motivo = texto(cuerpo?.motivo) ?? "devolucion";
  const observaciones = texto(cuerpo?.observaciones) ?? `Anulación de venta offline ${orderId}`;
  const dtoNotaCredito = {
    factura_id: facturaId,
    sesion_caja_id: orden.sesionCajaId,
    // Determinista: sale del id de la orden, no del reloj. Dos intentos de la
    // misma venta llevan el mismo numero y el backend no emite dos notas.
    numero_control: `NC-${orderId}`,
    motivo,
    tasa_cambio: tasa,
    observaciones,
    detalles: detallesNc,
    movimientos_caja: [
      {
        moneda: "VES",
        monto_original: totalVes,
        tasa_cambio: tasa,
        metodo_pago: metodoPago,
      },
    ],
  };

  // D6: la devolucion se encola como solicitud; nunca se aplica en local.
  // La reserva se escribe ANTES del POST, en una sola transaccion: es el candado
  // contra la nota de credito duplicada (dos llamadas, un reintento o un corte
  // despues de emitirla). Si ya existe, no se vuelve a llamar al backend.
  // Nace en `blocked` para que un ciclo de sincronizacion no empuje la devolucion
  // antes de que exista la nota de credito; se suelta al aceptarla el backend.
  const reserva = ctx.driver.transaction(() => {
    const existente = ctx.driver.get<{ seq: number; state: string }>(
      "SELECT seq, state FROM outbox WHERE idempotency_key = ?",
      [clave],
    );

    if (existente !== undefined) {
      return { seq: existente.seq, nueva: existente.state === "blocked" };
    }

    const fila = enqueue(ctx.driver, {
      kind: "transaccion",
      entityId: clave,
      idempotencyKey: clave,
      state: "blocked",
      payload: {
        id: clave,
        client_op_id: clave,
        ...(lease?.cajaId ? { caja_id: lease.cajaId } : {}),
        sesion_caja_id: orden.sesionCajaId,
        tipo: "Devolucion",
        moneda: "VES",
        monto_original: totalVes,
        tasa_cambio: tasa,
        metodo_pago: metodoPagoBackend(metodoPago) ?? metodoPago,
        descripcion: observaciones,
      },
      now,
    });

    return { seq: fila.seq, nueva: true };
  });

  if (!reserva.nueva) {
    return respuestaDeSalida(200, {
      data: { orderId, outboxSeq: reserva.seq, alreadyRequested: true },
      message: "La devolución ya estaba encolada",
    });
  }

  const nota = await reenviarAlBackend(ctx, {
    url: "/admin/notas-credito",
    method: "POST",
    data: dtoNotaCredito,
  });

  if (!nota.ok) {
    liberarReservaDevolucion(ctx.driver, reserva.seq, clave);
    return { status: 503, body: NEEDS_INTERNET_BODY };
  }

  const notaDuplicada =
    (nota.status === 400 || nota.status === 409) && esNotaCreditoYaEmitida(nota.body);

  if (!notaDuplicada && (nota.status < 200 || nota.status >= 300)) {
    liberarReservaDevolucion(ctx.driver, reserva.seq, clave);
    return respuestaDeSalida(nota.status >= 500 ? 502 : 409, {
      message:
        mensajeDelBackend(nota.body) ??
        `El servidor rechazó la nota de crédito (HTTP ${nota.status})`,
    });
  }

  const notaId = notaDuplicada ? null : idDeRespuesta(nota.body);

  // La nota de credito ya existe en el backend: recien ahora la devolucion puede
  // viajar en el proximo ciclo de sincronizacion. En la MISMA transaccion se
  // resuelve la venta y su fila order.created (T27/S24): la venta existe en el
  // backend y fue acreditada, asi que deja de ser un conflicto y no vuelve a
  // trabar el cierre ni a ofrecer salidas en la bandeja.
  ctx.driver.transaction(() => {
    releaseBlocked(ctx.driver, reserva.seq);
    resolverVentaAcreditada(ctx.driver, orderId);
  });

  return respuestaDeSalida(200, {
    data: {
      orderId,
      facturaId,
      outboxSeq: reserva.seq,
      alreadyRequested: notaDuplicada,
      ...(notaId === null ? {} : { notaCreditoId: notaId }),
    },
    message: notaDuplicada
      ? "La nota de crédito ya estaba emitida; devolución encolada"
      : "Nota de crédito emitida y devolución encolada",
  });
}

/**
 * Estados terminales honestos despues de una nota de credito aceptada (T27/S24):
 *
 * - `order_local.status = "refunded"`: la venta existe en el backend y fue
 *   acreditada; no es un conflicto ni se puede completar/sustituir (el marcador
 *   `devolucion:<orderId>` sigue haciendo que `completarVenta` y `sustituirLinea`
 *   la rechacen).
 * - `outbox(kind='order.created').state = "done"`: la operacion queda resuelta y
 *   deja de contar como pendiente o conflicto. `rearmConflict` solo mueve filas en
 *   `conflict`, asi que el rearme de la bandeja no la vuelve a empujar.
 */
function resolverVentaAcreditada(driver: SqlDriver, orderId: string): void {
  setOrderStatus(driver, orderId, "refunded");
  driver.run(
    `UPDATE outbox
        SET state = 'done', next_attempt_at = NULL, last_error = NULL
      WHERE entity_id = ? AND kind = 'order.created' AND state <> 'done'`,
    [orderId],
  );
}

/**
 * Suelta la reserva de la devolucion cuando la nota de credito no se emitio, para
 * que un reintento pueda volver a intentarla (con el mismo `numero_control`).
 */
function liberarReservaDevolucion(driver: SqlDriver, seq: number, clave: string): void {
  driver.transaction(() => {
    // Quien haya encolado Z/cierre detras de esta reserva no puede quedar
    // apuntando a una fila borrada: el LEFT JOIN la dejaria trabada para siempre.
    driver.run("UPDATE outbox SET depends_on = NULL WHERE depends_on = ?", [seq]);
    driver.run("DELETE FROM outbox WHERE seq = ? AND idempotency_key = ?", [seq, clave]);
  });
}

async function reenviarAlBackend(
  ctx: OfflineRequestContext,
  req: Omit<ForwardRequest, "headers"> & { headers?: Record<string, string> },
): Promise<ForwardResult> {
  if (ctx.forwarder === undefined) {
    return { ok: false, reason: "network", message: "sin forwarder" };
  }

  try {
    return await ctx.forwarder.forward({
      ...req,
      headers: { ...(ctx.headers ?? {}), ...(req.headers ?? {}) },
    });
  } catch (error) {
    return { ok: false, reason: "network", message: mensajeDeError(error) };
  }
}

function buscarFactura(
  body: unknown,
  filtro: { numeroControl: string | null; serieFiscal: string | null; sesionCajaId: string },
): Record<string, unknown> | null {
  const lista = Array.isArray(body)
    ? body
    : esRegistro(body) && Array.isArray(body.data)
      ? body.data
      : [];
  const facturas = lista.filter((fila): fila is Record<string, unknown> => esRegistro(fila));

  const coincide = (factura: Record<string, unknown>): boolean => {
    const nc = texto(factura.numero_control ?? factura.numeroControl);
    const serie = texto(factura.serie_fiscal ?? factura.serieFiscal);
    const sesion = texto(factura.sesion_caja_id ?? factura.sesionCajaId);

    if (filtro.numeroControl !== null && nc !== filtro.numeroControl) {
      return false;
    }

    if (filtro.numeroControl === null && filtro.serieFiscal !== null && serie !== filtro.serieFiscal) {
      return false;
    }

    return sesion === null || sesion === filtro.sesionCajaId;
  };

  return facturas.find(coincide) ?? null;
}

function cuerpoDeDetalle(body: unknown): Record<string, unknown> | null {
  if (!esRegistro(body)) {
    return null;
  }

  return esRegistro(body.data) ? body.data : body;
}

function construirDetallesNc(lineas: unknown[]): Array<Record<string, unknown>> | null {
  const detalles: Array<Record<string, unknown>> = [];

  for (const cruda of lineas) {
    const linea = registro(cruda);

    if (linea === null) {
      return null;
    }

    const descripcion = texto(linea.descripcion);
    const cantidad = numeroFinito(linea.cantidad);
    const precio = numeroFinito(linea.precio_unitario_ves ?? linea.precioUnitarioVes);

    if (descripcion === null || cantidad === null || cantidad <= 0 || precio === null || precio < 0) {
      return null;
    }

    const detalleId = texto(linea.id ?? linea.detalle_factura_id ?? linea.detalleFacturaId);
    const iva = numeroFinito(linea.iva_porcentaje ?? linea.ivaPorcentaje);

    detalles.push({
      ...(detalleId === null ? {} : { detalle_factura_id: detalleId }),
      descripcion,
      cantidad,
      precio_unitario_ves: precio,
      ...(iva === null ? {} : { iva_porcentaje: iva }),
    });
  }

  return detalles.length === 0 ? null : detalles;
}

function idDeRespuesta(body: unknown): string | null {
  if (!esRegistro(body)) {
    return null;
  }

  const data = esRegistro(body.data) ? body.data : esRegistro(body.nota) ? body.nota : null;

  if (data === null) {
    return null;
  }

  return texto(data.id ?? data._id);
}

function esNotaCreditoYaEmitida(body: unknown): boolean {
  const mensaje = (mensajeDelBackend(body) ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return /ya existe.*nota de credito|nota de credito.*ya existe|numero_control.*existe/.test(mensaje);
}

function mensajeDelBackend(body: unknown): string | null {
  if (typeof body === "string" && body.trim() !== "") {
    return body.trim();
  }

  if (!esRegistro(body)) {
    return null;
  }

  return texto(body.message ?? body.error);
}

function numeroFinito(valor: unknown): number | null {
  const numero = typeof valor === "string" ? Number(valor.trim() || Number.NaN) : valor;

  return typeof numero === "number" && Number.isFinite(numero) ? numero : null;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

/* ------------------------------------------------------------------ */
/* Caja y arqueo (S6, C3)                                              */
/* ------------------------------------------------------------------ */

/** Tipos que el backend admite en POST /admin/transacciones (enum PascalCase). */
const TIPOS_TRANSACCION_BACKEND: Record<string, string> = {
  venta: "Venta",
  gasto: "Gasto",
  devolucion: "Devolucion",
};

/** Metodos del POS -> enum MetodoPagoCaja del backend. */
const METODOS_PAGO_BACKEND: Record<string, string> = {
  efectivo: "Efectivo",
  cash: "Efectivo",
  dollars: "Efectivo",
  dollar: "Efectivo",
  usd: "Efectivo",
  efectivousd: "Efectivo",
  tarjetadebito: "TarjetaDebito",
  tarjeta: "TarjetaDebito",
  debito: "TarjetaDebito",
  tarjetacredito: "TarjetaCredito",
  transferencia: "Transferencia",
  transfer: "Transferencia",
  pagomovil: "PagoMovil",
  mobile: "PagoMovil",
  cheque: "Cheque",
  biopago: "Biopago",
  cashea: "Cashea",
  divisaelectronica: "DivisaElectronica",
  credito: "Credito",
  credit: "Credito",
  saldofavor: "SaldoFavor",
};

function normalizarClaveMetodo(metodo: string): string {
  return metodo
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s_-]/g, "");
}

function metodoPagoBackend(metodo: string): string | null {
  return METODOS_PAGO_BACKEND[normalizarClaveMetodo(metodo)] ?? null;
}

/** `transaccion`: movimiento del turno (gasto, devolucion, apertura) local. */
function guardarTransaccion(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(ctx.body);

  if (cuerpo === null) {
    throw new Error("transaccion necesita el movimiento en el body");
  }

  const tipoCrudo = requerirTexto(cuerpo.tipo, "tipo");
  const tipo = tipoCrudo.trim().toLowerCase();

  // C8: el traspaso entre cajas exige internet y aprobacion de otro usuario; no
  // se inventa un movimiento local que despues no se pueda conciliar.
  if (tipo === "traspaso") {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: "TRASPASO_NOT_ALLOWED_OFFLINE",
        message:
          "El traspaso de efectivo entre cajas no se puede hacer sin conexión: necesita internet y la aprobación de otro usuario.",
      },
    };
  }

  const tipoBackend = TIPOS_TRANSACCION_BACKEND[tipo];

  if (tipoBackend === undefined) {
    return {
      status: 400,
      body: {
        success: false,
        offline: true,
        code: "UNSUPPORTED_TRANSACTION_TYPE",
        message: `El tipo de movimiento "${tipoCrudo}" no se administra en esta terminal sin conexión.`,
      },
    };
  }

  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? sesionDelLease(ctx.driver);

  if (sesionCajaId === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }
  const metodo = requerirTexto(cuerpo.metodo ?? cuerpo.method, "metodo");
  const metodoBackend = metodoPagoBackend(metodo);

  if (metodoBackend === null) {
    return {
      status: 400,
      body: {
        success: false,
        offline: true,
        code: "UNSUPPORTED_PAYMENT_METHOD",
        message: `El método de pago "${metodo}" no tiene equivalente en el servidor: no se puede registrar sin conexión.`,
      },
    };
  }

  const moneda = monedaDePago(metodo, cuerpo.currency, cuerpo.moneda);
  const monedaBackend = esVes(moneda) ? "VES" : moneda.trim().toUpperCase();

  if (monedaBackend !== "VES" && monedaBackend !== "USD") {
    return {
      status: 400,
      body: {
        success: false,
        offline: true,
        code: "UNSUPPORTED_CURRENCY",
        message: `La moneda "${moneda}" no está soportada por el servidor.`,
      },
    };
  }
  const tasa = tasaDe(cuerpo.tasa ?? cuerpo.rate);
  const montoMayor = numeroDe(cuerpo.monto_original ?? cuerpo.montoOriginal ?? cuerpo.amount, "monto_original");
  const montoOriginal = aCentimos(montoMayor);
  const montoVesDeclarado = cuerpo.monto_ves ?? cuerpo.montoVes;
  // En unidades mayores primero y a centimos una sola vez: el payload de la cola
  // guarda el monto tal como viaja al backend (que trabaja en mayores).
  const montoVesMayor =
    montoVesDeclarado === undefined || montoVesDeclarado === null
      ? esVes(moneda)
        ? montoMayor
        : montoMayor * numeroDe(tasa, "tasa")
      : numeroDe(montoVesDeclarado, "monto_ves");
  const montoVes = aCentimos(montoVesMayor);
  const orderId = texto(cuerpo.order_id) ?? texto(cuerpo.orderId);
  const deviceTime = texto(cuerpo.device_time) ?? texto(cuerpo.deviceTime) ?? now;
  // `id`/`client_op_id` es la clave de idempotencia del backend (§7.2). Sin ella,
  // el movimiento se identifica por su (turno, tipo, metodo, moneda), que es la
  // misma regla del libro de caja: reintentar no suma dos veces.
  const idExplicito = texto(cuerpo.id) ?? texto(cuerpo.client_op_id);
  const cajaId =
    texto(cuerpo.caja_id) ?? texto(cuerpo.cajaId) ?? texto(loadLease(ctx.driver)?.cajaId);
  const descripcion =
    texto(cuerpo.descripcion) ??
    (orderId === null ? null : `Movimiento offline ${tipo} de ${orderId}`);

  // Sin id explicito, un movimiento de turno (sin orden) estrena id propio: la
  // clave derivada de (turno, tipo, metodo, moneda) pisaria dos gastos distintos
  // del mismo metodo. Con orderId o id explicito se conserva la idempotencia.
  const idMovimiento =
    idExplicito ??
    (orderId === null
      ? `cm:${sesionCajaId}:${tipo}:${metodo}:${moneda}:${globalThis.crypto.randomUUID()}`
      : undefined);

  const movimiento = ctx.driver.transaction(() => {
    const guardado = addCashMovement(ctx.driver, {
      sesionCajaId,
      orderId,
      tipo,
      metodo,
      moneda,
      montoOriginal,
      montoVes,
      tasa,
      deviceTime,
      id: idMovimiento,
    });

    enqueue(ctx.driver, {
      kind: "transaccion",
      entityId: guardado.id,
      idempotencyKey: guardado.id,
      payload: {
        // Cuerpo con los nombres del CreateTransaccionCajaDto real del backend.
        // Id determinista: un reintento tras perder la respuesta manda el mismo.
        id: guardado.id,
        client_op_id: guardado.id,
        ...(cajaId === null ? {} : { caja_id: cajaId }),
        sesion_caja_id: sesionCajaId,
        tipo: tipoBackend,
        moneda: monedaBackend,
        monto_original: montoMayor,
        tasa_cambio: Number(tasa),
        metodo_pago: metodoBackend,
        ...(descripcion === null ? {} : { descripcion }),
      },
      now,
    });

    return guardado;
  });

  return {
    status: 201,
    body: { success: true, offline: true, movementId: movimiento.id, message: "guardada local" },
  };
}

/**
 * `arqueo`: el conteo fisico se guarda tal cual, con su diferencia (C3). En la
 * MISMA transaccion se encola la operacion `arqueo` (§7.1: ventas -> transacciones
 * -> arqueo -> Z -> cierre) con una clave estable por turno, asi un reintento no
 * duplica el envio. La respuesta expone el esperado del libro local del turno
 * para que el cajero vea los mismos numeros offline y online.
 */
function guardarArqueo(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(ctx.body);

  if (cuerpo === null) {
    throw new Error("arqueo necesita el conteo fisico en el body");
  }

  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? sesionDelLease(ctx.driver);

  if (sesionCajaId === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const conteo = cuerpo.conteo_fisico ?? cuerpo.conteoFisico ?? null;

  if (conteo === null) {
    throw new Error("arqueo necesita el conteo fisico en el body");
  }

  const clave = `arqueo:${sesionCajaId}`;
  const payload = {
    ...cuerpo,
    id: clave,
    client_op_id: clave,
    sesion_caja_id: sesionCajaId,
    conteo_fisico: conteo,
  };
  const previa = ctx.driver.get<{ state: string }>(
    "SELECT state FROM outbox WHERE idempotency_key = ?",
    [clave],
  );

  if (previa?.state === "done") {
    return {
      status: 409,
      body: {
        success: false,
        offline: true,
        code: "ARQUEO_ALREADY_SYNCED",
        message:
          "El arqueo de este turno ya está registrado en el sistema: un recuento no se puede cambiar sin internet.",
      },
    };
  }

  const arqueo = ctx.driver.transaction(() => {
    const guardado = saveArqueo(ctx.driver, {
      sesionCajaId,
      conteoFisico: conteo,
      diferencia: cuerpo.diferencia ?? null,
      now,
    });

    const fila = enqueue(ctx.driver, {
      kind: "arqueo",
      entityId: clave,
      idempotencyKey: clave,
      payload,
      now,
    });

    // Si el arqueo todavia no viajo, un recuento del mismo turno actualiza el
    // cuerpo que se subira; la fila sigue siendo una sola (idempotencia). Si
    // habia quedado en conflicto, el recuento explicito la rearma.
    if (fila.state === "conflict") {
      ctx.driver.run(
        `UPDATE outbox
            SET state = 'pending', attempts = 0, next_attempt_at = NULL,
                last_error = NULL, payload_json = ?
          WHERE seq = ?`,
        [sealField(ctx.driver, JSON.stringify(payload)), fila.seq],
      );
    } else if (fila.state !== "done") {
      ctx.driver.run("UPDATE outbox SET payload_json = ? WHERE seq = ?", [
        sealField(ctx.driver, JSON.stringify(payload)),
        fila.seq,
      ]);
    }

    return guardado;
  });

  const totales = expectedTotals(ctx.driver, sesionCajaId);

  return {
    status: 201,
    body: {
      success: true,
      offline: true,
      sesionCajaId: arqueo.sesionCajaId,
      expectedTotals: totales,
      message: "guardada local",
    },
  };
}

/* ------------------------------------------------------------------ */
/* Reporte Z offline (S15, C9, T27)                                    */
/* ------------------------------------------------------------------ */

const Z_MODOS: readonly ZModo[] = ["maquina_fiscal", "pos80", "libro"];

/** Guarda la lectura del Z que imprimio la maquina fiscal (S15, §10). */
function guardarCapturaZMaquina(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(primerElemento(ctx.body));

  if (cuerpo === null) {
    return respuestaZInvalido("captura-maquina necesita la lectura del Z en el body");
  }

  const farmaciaId = farmaciaDeZPath(ctx.path);

  if (farmaciaId === null) {
    return respuestaZInvalido("la ruta del Z no trae la farmacia");
  }

  const lease = loadLease(ctx.driver);

  if (lease === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const fecha =
    texto(cuerpo.fiscal_date) ?? texto(cuerpo.fiscalDate) ?? fechaLocalDe(now) ?? now.slice(0, 10);
  const numeroCrudo = cuerpo.z_number_maquina ?? cuerpo.zNumberMaquina ?? cuerpo.z_number ?? cuerpo.zNumber;
  const lecturaMaquina = registro(cuerpo.maquina);
  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? lease.sesionCajaId;

  const input: ZPendingInput = {
    modo: "maquina_fiscal",
    farmaciaId,
    fecha,
    numeroZ: numeroZDe(numeroCrudo),
    lecturaMaquina,
    fiscalSerial: texto(cuerpo.fiscal_serial) ?? texto(cuerpo.fiscalSerial),
    totales: totalesZ(ctx.driver, sesionCajaId, lecturaMaquina),
    sesionCajaId,
    cajaId: lease.cajaId,
    agenteId: ctx.agent.id || lease.agentId,
  };

  return encolarZ(ctx, input, now);
}

/** Registra el Z en el libro de venta (S15, C9): cubre maquina_fiscal, pos80 y libro. */
function guardarReporteZ(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(primerElemento(ctx.body));

  if (cuerpo === null) {
    return respuestaZInvalido("el reporte Z necesita un cuerpo");
  }

  const farmaciaId = farmaciaDeZPath(ctx.path);

  if (farmaciaId === null) {
    return respuestaZInvalido("la ruta del Z no trae la farmacia");
  }

  const lease = loadLease(ctx.driver);

  if (lease === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? lease.sesionCajaId;
  const fechaDeclarada = texto(cuerpo.fiscal_date) ?? texto(cuerpo.fiscalDate);
  const captura = findPendingZCapture(ctx.driver, {
    sesionCajaId,
    fecha: fechaDeclarada ?? undefined,
  });
  const fecha =
    fechaDeclarada ??
    texto(captura?.registro.fiscal_date) ??
    texto(captura?.capturaMaquina.fiscal_date) ??
    fechaLocalDe(now) ??
    now.slice(0, 10);
  const numeroCrudo = cuerpo.z_number ?? cuerpo.zNumber;
  const numeroZ =
    numeroCrudo === undefined || numeroCrudo === null
      ? numeroZDe(captura?.registro.z_number ?? captura?.capturaMaquina.z_number_maquina)
      : numeroZDe(numeroCrudo);
  const maquinaCuerpo = registro(cuerpo.maquina);
  const maquina =
    maquinaCuerpo ??
    registro(captura?.capturaMaquina.maquina) ??
    registro(captura?.registro.maquina);
  const fiscalSerial =
    texto(cuerpo.fiscal_serial) ??
    texto(cuerpo.fiscalSerial) ??
    texto(captura?.registro.fiscal_serial);
  const modo = modoZDe(cuerpo.origen, farmaciaId, fecha, numeroZ, maquina, fiscalSerial, captura);

  const input: ZPendingInput = {
    modo,
    farmaciaId,
    fecha,
    numeroZ,
    lecturaMaquina: modo === "maquina_fiscal" ? maquina : null,
    fiscalSerial,
    totales: totalesZ(ctx.driver, sesionCajaId, modo === "maquina_fiscal" ? maquina : null),
    sesionCajaId,
    cajaId: lease.cajaId,
    agenteId: ctx.agent.id || lease.agentId,
  };

  return encolarZ(ctx, input, now);
}

/**
 * Valida y guarda el Z en la cola. Si ya existe la misma operacion (mismo turno,
 * fecha, origen y numero), actualiza su payload sin duplicar: la captura y el
 * registro del mismo Z son una sola fila.
 */
function encolarZ(
  ctx: OfflineRequestContext,
  input: ZPendingInput,
  now: string,
): OfflineResponse {
  const validacion = validarZPending(input);

  if (!validacion.ok) {
    return respuestaZInvalido(
      `Z pendiente invalido: faltan ${validacion.missing.join(", ")}`,
    );
  }

  const fila = upsertZReport(ctx.driver, input, {
    now,
    dependsOn: lastOutboxSeq(ctx.driver),
  });
  const payload = registro(fila.payload);
  const reg = registro(payload?.registro) ?? {};
  const maquina = registro(reg.maquina);
  const numero = typeof reg.z_number === "number" ? reg.z_number : null;
  const id = `Z-OFFLINE-${fila.seq}`;

  return {
    status: 201,
    body: {
      success: true,
      offline: true,
      pending: true,
      maquina_presente: maquina !== null,
      data: {
        id,
        pharmacy_id: input.farmaciaId,
        z_number: numero,
        fiscal_serial: texto(reg.fiscal_serial) ?? "",
        fiscal_date: texto(reg.fiscal_date) ?? input.fecha,
        origen: texto(reg.origen) ?? input.modo,
        libro_estado: "Pendiente",
        maquina,
      },
    },
  };
}

/** Acepta la lectura plana del backend o la forma anidada de la UI de recaptura. */
function normalizarMaquinaRecaptura(
  raw: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (raw === null) return null;
  const anidada = esRegistro(raw.z_report) ? raw.z_report : esRegistro(raw.zReport) ? raw.zReport : null;
  if (anidada === null) return raw;
  const plana: Record<string, unknown> = {};
  const numeros: Array<[string, unknown]> = [
    ["total", anidada.total_ves ?? anidada.totalVes ?? anidada.total],
    ["exento", anidada.exento],
    ["base", anidada.base],
    ["iva", anidada.iva],
  ];
  for (const [clave, valor] of numeros) {
    const n = numeroFinito(valor);
    if (n !== null) plana[clave] = n;
  }
  const docFrom = texto(anidada.doc_from) ?? texto(anidada.documento_desde);
  const docTo =
    texto(anidada.doc_to) ??
    texto(anidada.documento_hasta) ??
    texto(anidada.ultimo_documento);
  if (docFrom !== null) plana.doc_from = docFrom;
  if (docTo !== null) plana.doc_to = docTo;
  if (esRegistro(anidada.detalle)) plana.detalle = anidada.detalle;
  return plana;
}

function respuestaZInvalido(message: string): OfflineResponse {
  return {
    status: 400,
    body: { success: false, offline: true, code: "Z_INVALID", message },
  };
}

/** Codigo del rechazo cuando falta el motivo de la recaptura (C10). */
const Z_RECAPTURE_REASON_REQUIRED_CODE = "Z_RECAPTURE_REASON_REQUIRED";

/**
 * `z.recapture`: recaptura un Z fisico perdido desde la lectura de la maquina
 * (C10).
 *
 * Es una accion local que entra a la MISMA cola que T27 (`z.report`, idempotente
 * por turno/fecha/origen/numero) y que deja auditoria de quien la hizo y por que:
 * la fila de `sync_log` con fase `audit` lleva el agente autenticado y el motivo.
 * Sin motivo no se recaptura nada: la recaptura de un cierre fiscal siempre tiene
 * que poder explicarse.
 */
function recapturarZ(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(primerElemento(ctx.body));

  if (cuerpo === null) {
    return respuestaZInvalido("la recaptura del Z necesita la lectura de la maquina en el body");
  }

  const motivoCrudo = cuerpo.motivo ?? cuerpo.reason;
  const motivo = typeof motivoCrudo === "string" ? motivoCrudo.trim() : "";

  if (motivo === "") {
    return {
      status: 400,
      body: {
        success: false,
        offline: true,
        code: Z_RECAPTURE_REASON_REQUIRED_CODE,
        message:
          "La recaptura del Z necesita un motivo: queda auditado quién la hizo y por qué.",
      },
    };
  }

  const lease = loadLease(ctx.driver);

  if (lease === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const farmaciaId = texto(cuerpo.farmaciaId ?? cuerpo.farmacia_id) ?? lease.pharmacyId;

  if (typeof farmaciaId !== "string" || farmaciaId === "") {
    return respuestaZInvalido("la recaptura del Z no trae la farmacia");
  }

  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? lease.sesionCajaId;
  const fecha =
    texto(cuerpo.fiscal_date) ?? texto(cuerpo.fiscalDate) ?? fechaLocalDe(now) ?? now.slice(0, 10);
  const maquinaCruda = registro(
    cuerpo.maquina ?? cuerpo.lectura_maquina ?? cuerpo.lecturaMaquina,
  );
  const maquina = normalizarMaquinaRecaptura(maquinaCruda);
  const zReportCrudo = esRegistro(maquinaCruda?.z_report ?? maquinaCruda?.zReport)
    ? (maquinaCruda?.z_report ?? maquinaCruda?.zReport)
    : null;
  const numeroCrudo =
    cuerpo.z_number_maquina ??
    cuerpo.z_number ??
    cuerpo.zNumber ??
    maquina?.z_number ??
    maquina?.z_number_maquina ??
    (esRegistro(zReportCrudo) ? zReportCrudo.numero ?? zReportCrudo.z_number : undefined);
  const numeroZ = numeroZDe(numeroCrudo);
  const origenCrudo = cuerpo.origen ?? cuerpo.origen_facturacion;
  // La recaptura es desde la lectura de la maquina; si el cuerpo declara otro
  // origen valido, manda el declarado (misma regla que el registro del Z).
  const origenDeclarado = texto(origenCrudo)?.trim().toLowerCase();
  const modo: ZModo =
    origenDeclarado !== undefined && (Z_MODOS as readonly string[]).includes(origenDeclarado)
      ? (origenDeclarado as ZModo)
      : "maquina_fiscal";
  const agenteId = ctx.agent.id || lease.agentId;

  const input: ZPendingInput = {
    modo,
    farmaciaId,
    fecha,
    numeroZ,
    lecturaMaquina: modo === "maquina_fiscal" ? maquina : null,
    fiscalSerial:
      texto(cuerpo.fiscal_serial) ??
      texto(cuerpo.fiscalSerial) ??
      texto(maquinaCruda?.fiscal_serial) ??
      texto(maquinaCruda?.fiscalSerial) ??
      texto(maquinaCruda?.serial_maquina) ??
      texto(maquinaCruda?.serialMaquina),
    totales: totalesZ(ctx.driver, sesionCajaId, modo === "maquina_fiscal" ? maquina : null),
    sesionCajaId,
    cajaId: lease.cajaId,
    agenteId,
  };
  const validacion = validarZPending(input);

  if (!validacion.ok) {
    return respuestaZInvalido(
      `Z pendiente invalido: faltan ${validacion.missing.join(", ")}`,
    );
  }

  const idempotencyKey = zIdempotencyKey(input);

  const { fila, syncLogId } = ctx.driver.transaction(() => {
    const guardada = upsertZReport(ctx.driver, input, {
      now,
      dependsOn: lastOutboxSeq(ctx.driver),
    });
    const auditId = logSync(ctx.driver, {
      at: now,
      phase: "audit",
      kind: "z.report",
      outcome: "recapture",
      payloadExcerpt: JSON.stringify({
        agentId: agenteId,
        reason: motivo,
        sesionCajaId,
        farmaciaId,
        idempotencyKey,
      }),
      error: null,
    });

    return { fila: guardada, syncLogId: auditId };
  });

  const payload = registro(fila.payload);
  const reg = registro(payload?.registro) ?? {};
  const maquinaGuardada = registro(reg.maquina);
  const numero = typeof reg.z_number === "number" ? reg.z_number : null;

  return {
    status: 201,
    body: {
      success: true,
      offline: true,
      pending: true,
      recaptured: true,
      maquina_presente: maquinaGuardada !== null,
      audit: { agentId: agenteId, reason: motivo, at: now, syncLogId },
      data: {
        id: `Z-OFFLINE-${fila.seq}`,
        pharmacy_id: farmaciaId,
        z_number: numero,
        fiscal_serial: texto(reg.fiscal_serial) ?? "",
        fiscal_date: texto(reg.fiscal_date) ?? fecha,
        origen: texto(reg.origen) ?? input.modo,
        libro_estado: "Pendiente",
        maquina: maquinaGuardada,
      },
    },
  };
}

/**
 * Modo de facturacion del Z. El cliente online manda `origen`; cuando no viene
 * (fallback POS80 o carga manual del libro) se infiere de la lectura de maquina y
 * del serial sintetico, sin inventar una captura donde no la hay.
 */
function modoZDe(
  origenCrudo: unknown,
  farmaciaId: string,
  fecha: string,
  numeroZ: string | number | null,
  maquina: Record<string, unknown> | null,
  fiscalSerial: string | null,
  captura: ReturnType<typeof findPendingZCapture>,
): ZModo {
  const origen = texto(origenCrudo)?.trim().toLowerCase();

  if (origen !== undefined && (Z_MODOS as readonly string[]).includes(origen)) {
    return origen as ZModo;
  }

  if (maquina !== null) {
    return "maquina_fiscal";
  }

  if (captura !== null && texto(captura.registro.origen) === "maquina_fiscal") {
    return "maquina_fiscal";
  }

  if (
    numeroZ !== null &&
    fiscalSerial !== null &&
    fiscalSerial === `${farmaciaId}-${fecha}-${String(numeroZ)}`
  ) {
    return "pos80";
  }

  return "libro";
}

function totalesZ(
  driver: SqlDriver,
  sesionCajaId: string,
  maquina: Record<string, unknown> | null,
): Record<string, unknown> {
  if (maquina !== null && Object.keys(maquina).length > 0) {
    return { ...maquina };
  }

  return { totalVes: expectedTotals(driver, sesionCajaId).totalVes };
}

function numeroZDe(valor: unknown): string | number | null {
  if (typeof valor === "number") {
    return Number.isFinite(valor) ? valor : null;
  }

  if (typeof valor === "string") {
    const limpio = valor.trim();
    return limpio === "" ? null : limpio;
  }

  return null;
}

/** Id de farmacia de `/admin/farmacias/{id}/z-reports[/captura-maquina]`. */
function farmaciaDeZPath(path: string): string | null {
  const limpio = path.split("?")[0].split("#")[0];
  const match = /^\/admin\/farmacias\/([^/]+)\/z-reports(?:\/captura-maquina)?$/i.exec(limpio);

  if (match === null || match[1] === "") {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/* ------------------------------------------------------------------ */
/* Lecturas (§6.1, §9, D1)                                             */
/* ------------------------------------------------------------------ */

/** `session`: sin red el turno sale del lease firmado al abrir caja (§9, A3). */
function leerSesion(ctx: OfflineRequestContext): OfflineResponse {
  const lease = loadLease(ctx.driver);

  if (lease === null) {
    // A1: nunca hubo login. No se inventa un turno.
    return { status: 409, body: NO_SESSION_BODY };
  }

  return {
    status: 200,
    body: {
      success: true,
      offline: true,
      data: {
        // S21/A3/B9: la sesion local trae la forma que ya parsea el POS y los
        // campos del lease firmado.
        sesion: localSessionResponse(lease),
        saldo_teorico: { ves: 0, usd: 0 },
      },
    },
  };
}

/**
 * `catalog`: lecturas del cache local con stock EFECTIVO (§6.1, S22).
 *
 * El stock que se muestra nunca es el del servidor solo: es el snapshot menos las
 * ventas locales que todavia no volvieron al backend. Mostrar el del servidor
 * vende dos veces el mismo frasco.
 *
 * La respuesta tiene la MISMA forma que `GET /admin/Pharmacy/{id}/medications/cursor`
 * online (`medications`, `next_cursor`, `has_more`, `total`/`resumen` opcionales),
 * porque el POS la consume con `productsService.getCursorInventory` sin saber si
 * contesto el backend o el cache local. Acepta los params que manda el POS, que
 * viajan en el query string de la URL (`query`, `limit`, `stock_filter`, `cursor`,
 * `offset`, `resumen`) ademas de los `barCode`/`productId` del escaner.
 */
function leerCatalogo(ctx: OfflineRequestContext): OfflineResponse {
  const params = parametrosDeRequest(ctx);
  const pharmacyId = farmaciaDelPath(ctx.path);
  const barCode = normalizeBarcode(
    texto(params.barCode ?? params.bar_code ?? params.barcode) ?? "",
  );
  const productId = texto(params.productId ?? params.product_id);
  const query = texto(params.query);

  const filas = searchProducts(ctx.driver, {
    productId: productId ?? undefined,
    barCode: barCode === "" ? undefined : barCode,
    query: query ?? undefined,
    pharmacyId: pharmacyId ?? undefined,
  });

  const stockFilter = (texto(params.stock_filter ?? params.stockFilter) ?? "").toLowerCase();
  const vistas = filas
    .map((fila) => {
      const stock = effectiveStock(ctx.driver, fila.productId, fila.lote);
      return { fila, stock, vista: vistaDeCatalogo(fila, stock) };
    })
    .filter(({ stock }) => {
      if (stockFilter === "in") return stock > 0;
      if (stockFilter === "out") return stock <= 0;
      return true;
    })
    .sort(
      (a, b) =>
        b.stock - a.stock ||
        a.fila.productId.localeCompare(b.fila.productId) ||
        a.fila.lote.localeCompare(b.fila.lote),
    );

  const limit = limitarEntero(numeroDeParam(params.limit), 50, 1, 200);
  const offsetParam = limitarEntero(numeroDeParam(params.offset), 0, 0, Number.MAX_SAFE_INTEGER);
  const offsetCursor = decodificarCursorCatalogo(texto(params.cursor));
  const offset = offsetCursor ?? offsetParam;
  const pagina = vistas.slice(offset, offset + limit);
  const hasMore = offset + pagina.length < vistas.length;
  const nextCursor = hasMore ? codificarCursorCatalogo(offset + limit) : null;
  const conResumen = esBooleanoVerdadero(params.resumen);

  const body: Record<string, unknown> = {
    // 3: el cache local se marca para que un catalogo viejo (el reenvio al
    // backend fallo o no habia red) no pase por dato fresco del servidor.
    offline: true,
    medications: pagina.map((item) => item.vista),
    next_cursor: nextCursor,
    has_more: hasMore,
  };

  if (conResumen) {
    const valorVenta = redondear2(
      vistas.reduce((total, item) => total + item.stock * item.vista.price, 0),
    );
    const valorCosto = redondear2(
      vistas.reduce((total, item) => total + item.stock * item.vista.base_price, 0),
    );
    body.total = vistas.length;
    body.resumen = {
      total_articulos: vistas.length,
      valor_costo: valorCosto,
      valor_venta: valorVenta,
      sin_costo: 0,
      articulos_bajo_stock: 0,
    };
  }

  return { status: 200, body };
}

interface VistaCatalogo {
  productId: string;
  brand: string;
  activeIngredient: string;
  dosage: string;
  tablets: string;
  barCode: string;
  name: string;
  image: string;
  category: string;
  subcategory: string;
  price: number;
  base_price: number;
  profit_percentage: number | null;
  discount: number | null;
  quantity: number | null;
  stock: number;
  description: string;
  controlled: boolean;
  vat: number;
  antibiotic: boolean;
  minimum: number;
  timestamp: number | null;
  lote: string;
  productType: null;
}

/** Fila del cache local -> elemento `medications` con la forma del backend. */
function vistaDeCatalogo(fila: CatalogProduct, stock: number): VistaCatalogo {
  return {
    productId: fila.productId,
    brand: "",
    activeIngredient: "",
    dosage: "",
    tablets: "",
    barCode: fila.barCode ?? "",
    name: fila.name,
    image: "",
    category: "",
    subcategory: "",
    price: fila.price / 100,
    base_price: fila.basePrice / 100,
    profit_percentage: null,
    discount: null,
    quantity: stock,
    stock,
    description: "",
    controlled: fila.controlled === true,
    vat: fila.vat ?? 0,
    antibiotic: false,
    minimum: 0,
    timestamp: null,
    lote: fila.lote,
    productType: null,
  };
}

/** Parametros del query string de la URL + `params` del proxy (estos mandan). */
function parametrosDeRequest(ctx: OfflineRequestContext): Record<string, unknown> {
  const salida: Record<string, unknown> = {};
  const queryIndex = ctx.path.indexOf("?");

  if (queryIndex >= 0) {
    const queryString = ctx.path.slice(queryIndex + 1).split("#")[0];

    for (const [clave, valor] of new URLSearchParams(queryString)) {
      salida[clave] = valor;
    }
  }

  for (const [clave, valor] of Object.entries(ctx.params ?? {})) {
    if (valor !== undefined) {
      salida[clave] = valor;
    }
  }

  return salida;
}

function farmaciaDelPath(path: string): string | null {
  const limpio = path.split("?")[0].split("#")[0];
  const match = /^\/admin\/pharmacy\/([^/]+)\/medications\/cursor$/i.exec(limpio);

  if (match === null) {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function numeroDeParam(valor: unknown): number | null {
  const numero =
    typeof valor === "number" ? valor : Number(String(valor ?? "").trim() || Number.NaN);

  return typeof numero === "number" && Number.isFinite(numero) ? numero : null;
}

function limitarEntero(valor: number | null, porDefecto: number, min: number, max: number): number {
  if (valor === null) {
    return porDefecto;
  }

  return Math.min(max, Math.max(min, Math.trunc(valor)));
}

function esBooleanoVerdadero(valor: unknown): boolean {
  if (valor === true || valor === 1) return true;
  if (typeof valor !== "string") return false;
  const limpio = valor.trim().toLowerCase();
  return limpio === "true" || limpio === "1" || limpio === "si";
}

function codificarCursorCatalogo(offset: number): string {
  return Buffer.from(`offset:${offset}`, "utf8").toString("base64url");
}

function decodificarCursorCatalogo(cursor: string | null): number | null {
  if (cursor === null) {
    return null;
  }

  try {
    const textoCursor = Buffer.from(cursor, "base64url").toString("utf8");
    const match = /^offset:(\d+)$/.exec(textoCursor);
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

function redondear2(valor: number): number {
  return Math.round(valor * 100) / 100;
}

/** `rate`: la tasa congelada al abrir turno (D1, D2). Sin tasa no se convierte nada. */
function leerTasa(ctx: OfflineRequestContext): OfflineResponse {
  const tasa = getNumberMeta(ctx.driver, RATE_META_KEY);

  if (tasa === null) {
    return {
      status: 503,
      body: {
        ...NEEDS_INTERNET_BODY,
        message:
          "No hay una tasa congelada en esta terminal: se necesita internet para obtenerla al abrir el turno.",
      },
    };
  }

  return { status: 200, body: { success: true, offline: true, tipocambio: tasa } };
}

/* ------------------------------------------------------------------ */
/* Turno                                                               */
/* ------------------------------------------------------------------ */

/**
 * Turno del request: el que manda el POS en el query/body, o el del lease abierto
 * en esta terminal (la terminal atiende una caja a la vez).
 */
function sesionDe(ctx: OfflineRequestContext, modelo: Record<string, unknown>): string | null {
  return (
    texto(ctx.params.sesion_caja_id) ??
    texto(ctx.params.sesionCajaId) ??
    texto(modelo.sesion_caja_id) ??
    texto(modelo.sesionCajaId) ??
    sesionDelLease(ctx.driver)
  );
}

function sesionDelLease(driver: SqlDriver): string | null {
  return loadLease(driver)?.sesionCajaId ?? null;
}

/* ------------------------------------------------------------------ */
/* Lectura del body                                                    */
/* ------------------------------------------------------------------ */

/** `submitOrder` manda `[order]`; un reintento puede mandar el objeto suelto. */
function primerElemento(body: unknown): unknown {
  return Array.isArray(body) ? body[0] : body;
}

function registro(valor: unknown): Record<string, unknown> | null {
  if (typeof valor !== "object" || valor === null || Array.isArray(valor)) {
    return null;
  }

  return valor as Record<string, unknown>;
}

function texto(valor: unknown): string | null {
  if (typeof valor === "number") {
    return Number.isFinite(valor) ? String(valor) : null;
  }

  if (typeof valor !== "string") {
    return null;
  }

  const limpio = valor.trim();

  return limpio === "" ? null : limpio;
}

function requerirTexto(valor: unknown, campo: string): string {
  const limpio = texto(valor);

  if (limpio === null) {
    throw new Error(`falta ${campo} en el movimiento local`);
  }

  return limpio;
}

/** Numero finito, en unidades mayores. Acepta string numerico del wire. */
function numeroDe(valor: unknown, campo: string): number {
  const numero = typeof valor === "string" ? Number(valor.trim() || Number.NaN) : valor;

  if (typeof numero !== "number" || !Number.isFinite(numero)) {
    throw new Error(`${campo} tiene que ser un numero, llego ${JSON.stringify(valor)}`);
  }

  return numero;
}

function numeroEntero(valor: unknown, campo: string): number {
  const numero = numeroDe(valor, campo);

  if (!Number.isInteger(numero)) {
    throw new Error(`${campo} tiene que ser un entero, llego ${numero}`);
  }

  return numero;
}

/** Unidades mayores -> centimos. El unico redondeo del camino de dinero. */
function aCentimos(mayor: number): number {
  return Math.round(mayor * 100);
}

/** Tasa congelada como TEXT decimal exacto (no es dinero, §5.1). */
function tasaDe(valor: unknown): string {
  const tasa = texto(valor);

  if (tasa === null || !Number.isFinite(Number(tasa)) || Number(tasa) <= 0) {
    throw new Error(`la tasa de la orden tiene que ser un numero positivo, llego ${JSON.stringify(valor)}`);
  }

  return tasa;
}

function esVes(moneda: string): boolean {
  return moneda.trim().toUpperCase() === "VES";
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el request offline: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
