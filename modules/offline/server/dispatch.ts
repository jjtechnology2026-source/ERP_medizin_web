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
import type { SqlDriver } from "../lib/db/driver.ts";
import { localHandlerFor } from "../lib/gate.ts";
import { enqueue } from "../lib/outbox/engine.ts";
import { effectiveStock, findByBarcode, findByProductId } from "../lib/repos/catalog.ts";
import { addCashMovement, saveArqueo } from "../lib/repos/cash-ledger.ts";
import { loadLease } from "../lib/repos/lease.ts";
import { getNumberMeta } from "../lib/repos/meta.ts";
import { createLocalOrder, getLocalOrder, type LocalOrderInput } from "../lib/repos/orders.ts";

/** Respuesta exacta de §8 para lo que exige backend. */
export const NEEDS_INTERNET_BODY = {
  success: false,
  offline: true,
  code: "NEEDS_INTERNET",
  message: "Esta operación necesita internet",
} as const;

/**
 * Clave de `meta` con la tasa congelada al abrir turno (D1, D2). La escribe el
 * arranque del turno (T10/T13); aca solo se lee.
 */
export const RATE_META_KEY = "rate";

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

  const now = canonical(ctx.now);

  switch (handler.kind) {
    case "order.created":
      return guardarVenta(ctx, now);
    case "transaccion":
      return guardarTransaccion(ctx, now);
    case "arqueo":
      return guardarArqueo(ctx, now);
    case "session":
      return leerSesion(ctx);
    case "catalog":
      return leerCatalogo(ctx);
    case "rate":
      return leerTasa(ctx);
  }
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

  // D12: el doble clic en cobrar vuelve con el mismo id. Se devuelve lo mismo y no
  // se escribe nada: ni segunda orden, ni doble descuento de stock.
  if (getLocalOrder(ctx.driver, orderId) !== null) {
    return ventaGuardada(orderId);
  }

  const sesionCajaId = sesionDe(ctx, modelo);

  if (sesionCajaId === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const orden = leerOrden(ctx, modelo, orderId, sesionCajaId, now);

  // A5/B1: la venta y su lugar en la cola se guardan juntos o no se guarda nada.
  ctx.driver.transaction(() => {
    createLocalOrder(ctx.driver, orden);

    enqueue(ctx.driver, {
      kind: "order.created",
      entityId: orderId,
      // El body exacto para reenviar al backend, con su turno: la cola tiene que
      // poder reproducir la operacion sin volver a mirar el request.
      payload: { sesionCajaId, order: modelo },
      idempotencyKey: orderId,
      now,
    });
  });

  return ventaGuardada(orderId);
}

function ventaGuardada(orderId: string): OfflineResponse {
  return {
    status: 201,
    body: { success: true, offline: true, orderId, message: "guardada local" },
  };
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
): LocalOrderInput {
  const tasa = tasaDe(modelo.rate);
  const deviceTime = texto(modelo.date) ?? now;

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
    items: leerLineas(ctx.driver, modelo),
    payments: leerPagos(modelo, tasa),
    status: "pending",
    payload: modelo,
    fiscalNumeroControl: texto(modelo.numeroControlInterno),
    fiscalSerie: texto(modelo.serieFiscal),
    deviceTime,
    createdAt: now,
  };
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
function leerLineas(driver: SqlDriver, modelo: Record<string, unknown>): LocalOrderInput["items"] {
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
    const moneda = texto(pago.currency) ?? texto(pago.moneda) ?? "VES";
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
/* Caja y arqueo (S6, C3)                                              */
/* ------------------------------------------------------------------ */

/** `transaccion`: movimiento del turno (gasto, devolucion, apertura) local. */
function guardarTransaccion(ctx: OfflineRequestContext, now: string): OfflineResponse {
  const cuerpo = registro(ctx.body);

  if (cuerpo === null) {
    throw new Error("transaccion necesita el movimiento en el body");
  }

  const sesionCajaId =
    texto(cuerpo.sesion_caja_id) ?? texto(cuerpo.sesionCajaId) ?? sesionDelLease(ctx.driver);

  if (sesionCajaId === null) {
    return { status: 409, body: NO_SESSION_BODY };
  }

  const tipo = requerirTexto(cuerpo.tipo, "tipo");
  const metodo = requerirTexto(cuerpo.metodo ?? cuerpo.method, "metodo");
  const moneda = texto(cuerpo.moneda) ?? texto(cuerpo.currency) ?? "VES";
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
      id: idExplicito ?? undefined,
    });

    enqueue(ctx.driver, {
      kind: "transaccion",
      entityId: guardado.id,
      idempotencyKey: guardado.id,
      payload: {
        sesion_caja_id: sesionCajaId,
        tipo,
        metodo,
        moneda,
        monto_original: montoMayor,
        monto_ves: montoVesMayor,
        tasa,
        ...(orderId === null ? {} : { order_id: orderId }),
        device_time: deviceTime,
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
 * `arqueo`: el conteo fisico se guarda tal cual, con su diferencia (C3). Se sube
 * con el cierre, asi que no se encola solo (§7.1: ventas -> transacciones ->
 * arqueo -> Z -> cierre).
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

  const arqueo = saveArqueo(ctx.driver, {
    sesionCajaId,
    conteoFisico: conteo,
    diferencia: cuerpo.diferencia ?? null,
    now,
  });

  return {
    status: 201,
    body: {
      success: true,
      offline: true,
      sesionCajaId: arqueo.sesionCajaId,
      message: "guardada local",
    },
  };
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
    body: { success: true, offline: true, data: { sesion: lease } },
  };
}

/**
 * `catalog`: lecturas del cache local con stock EFECTIVO (§6.1).
 *
 * El stock que se muestra nunca es el del servidor solo: es el snapshot menos las
 * ventas locales que todavia no volvieron al backend. Mostrar el del servidor
 * vende dos veces el mismo frasco.
 */
function leerCatalogo(ctx: OfflineRequestContext): OfflineResponse {
  const barCode = normalizeBarcode(
    ctx.params.barCode ?? ctx.params.bar_code ?? ctx.params.barcode ?? "",
  );
  const productId = texto(ctx.params.productId) ?? texto(ctx.params.product_id);

  const filas =
    barCode !== ""
      ? findByBarcode(ctx.driver, barCode)
      : productId !== null
        ? findByProductId(ctx.driver, productId)
        : [];

  return {
    status: 200,
    body: {
      success: true,
      offline: true,
      // D8: lista vacia es "no esta en el catalogo local", no "hay 0".
      products: filas.map((fila) => ({
        ...fila,
        effectiveStock: effectiveStock(ctx.driver, fila.productId, fila.lote),
      })),
    },
  };
}

/** `rate`: la tasa congelada al abrir turno (D1, D2). Sin tasa no se convierte nada. */
function leerTasa(ctx: OfflineRequestContext): OfflineResponse {
  const tasa = getNumberMeta(ctx.driver, RATE_META_KEY);

  if (tasa === null) {
    return { status: 503, body: NEEDS_INTERNET_BODY };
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
