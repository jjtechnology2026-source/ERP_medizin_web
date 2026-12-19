// Salidas legales de la bandeja de pendientes (S16, S17 / casos D5, D6, H4 de
// `odd/tasks/pos-offline-desktop.md` y §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// Tres salidas, cada una con su regla:
// - Completar: reenvia la MISMA orden (idempotencia por `client_order_id`), sin
//   ruta nueva en el backend.
// - Sustituir producto: solo se permite si la venta NO tiene comprobante fiscal
//   (S17); cambia una linea por otra del cache local y rearma la orden.
// - Anular con devolucion: solo con comprobante fiscal y por nota de credito
//   online; la parte local de esa salida vive en el servidor, no aplica nada.
//
// Este modulo es PURO en el sentido de que no habla con la red ni lee el reloj:
// la hora entra por parametro. Todo lo que toca SQLite pasa dentro de
// `driver.transaction`: o queda la salida completa o no queda nada.
//
// DINERO: los precios y totales de la base local son INTEGER en unidades
// menores. El precio del reemplazo sale tal cual de `product_cache`; el total se
// recalcula sumando lineas, sin redondear nada.

import { normalizeBarcode } from "../../cash-register/lib/barcode.ts";
import type { SqlDriver } from "./db/driver.ts";
import { openField, sealField } from "./db/field-crypto.ts";
import { rearmConflict } from "./outbox/engine.ts";
import { addCashMovement } from "./repos/cash-ledger.ts";
import { monedaDePago } from "./payment-currency.ts";
import { getLocalOrder, setOrderStatus, type LocalOrder } from "./repos/orders.ts";
import type { LegalExitId } from "./pending-items.ts";

/** Lo minimo que la matriz necesita de una venta local. */
export interface ExitOrderState {
  status: string;
  fiscalNumeroControl?: string | null;
  fiscalSerie?: string | null;
  /** Ya hay una devolucion reservada o con nota de credito emitida para la venta. */
  refundRequested?: boolean;
}

export interface ExitAvailability {
  enabled: boolean;
  /** Siempre presente: un motivo legible para el cajero, tambien si se habilita. */
  reason: string;
}

export type ExitAvailabilityMatrix = Record<LegalExitId, ExitAvailability>;

const SIN_CONFLICTO =
  "La venta todavía no está en conflicto: estas salidas se habilitan cuando el servidor la rechaza.";
const SIN_INTERNET =
  "Esta salida necesita internet: vuelve a intentarlo cuando vuelva la conexión.";
const SIN_COMPROBANTE =
  "La venta no tiene comprobante fiscal: no hay factura que anular; usa Completar o Sustituir.";
const CON_COMPROBANTE =
  "La venta ya tiene comprobante fiscal: no se puede sustituir un producto; hay que anular con devolución.";
const YA_ANULADA =
  "La venta ya se anuló con nota de crédito: no se puede completar ni sustituir; la devolución ya está encolada.";

/**
 * La devolucion encolada (`devolucion:<orderId>` en el outbox) es el marcador
 * local de que la venta ya se anulo con nota de credito (D5).
 */
export function tieneDevolucion(driver: SqlDriver, orderId: string): boolean {
  return (
    driver.get("SELECT seq FROM outbox WHERE idempotency_key = ?", [`devolucion:${orderId}`]) !==
    undefined
  );
}

/** Una venta tiene comprobante fiscal si trae numero de control o serie. */
export function hasFiscalReceipt(
  order: Pick<ExitOrderState, "fiscalNumeroControl" | "fiscalSerie"> | null | undefined,
): boolean {
  return textoNoVacio(order?.fiscalNumeroControl) || textoNoVacio(order?.fiscalSerie);
}

/**
 * Matriz de disponibilidad de las tres salidas.
 *
 * Orden de las reglas (deliberado):
 * 1. La venta tiene que estar en conflicto o rechazada; una venta que todavia se
 *    esta sincronizando no se toca.
 * 2. La regla legal de cada salida (comprobante fiscal si / no) manda sobre la
 *    red: primero se dice que esa salida no es legal para esta venta, despues que
 *    falta internet.
 * 3. Sin red ninguna se habilita: las tres necesitan confirmar contra el backend.
 */
export function exitAvailability(
  order: ExitOrderState | null | undefined,
  options: { online: boolean },
): ExitAvailabilityMatrix {
  const online = options?.online === true;
  const enConflicto = order?.status === "conflict" || order?.status === "rejected";
  const fiscal = hasFiscalReceipt(order);

  // D5: con la devolucion ya emitida ninguna salida se ofrece; rearmar la venta
  // reenviaria una operacion ya anulada con nota de credito.
  if (order?.refundRequested === true) {
    const cerrada = { enabled: false, reason: YA_ANULADA };

    return { completar: cerrada, sustituir: cerrada, "anular-devolucion": cerrada };
  }

  return {
    completar: completarDisponibilidad(enConflicto, online),
    sustituir: sustituirDisponibilidad(enConflicto, fiscal, online),
    "anular-devolucion": anularDisponibilidad(enConflicto, fiscal, online),
  };
}

function completarDisponibilidad(enConflicto: boolean, online: boolean): ExitAvailability {
  if (!enConflicto) {
    return { enabled: false, reason: SIN_CONFLICTO };
  }

  if (!online) {
    return { enabled: false, reason: SIN_INTERNET };
  }

  return {
    enabled: true,
    reason: "Reintenta enviar la misma venta al servidor.",
  };
}

function sustituirDisponibilidad(
  enConflicto: boolean,
  fiscal: boolean,
  online: boolean,
): ExitAvailability {
  if (!enConflicto) {
    return { enabled: false, reason: SIN_CONFLICTO };
  }

  if (fiscal) {
    return { enabled: false, reason: CON_COMPROBANTE };
  }

  if (!online) {
    return { enabled: false, reason: SIN_INTERNET };
  }

  return {
    enabled: true,
    reason: "Cambia un producto de la venta y la vuelve a enviar al servidor.",
  };
}

function anularDisponibilidad(
  enConflicto: boolean,
  fiscal: boolean,
  online: boolean,
): ExitAvailability {
  if (!enConflicto) {
    return { enabled: false, reason: SIN_CONFLICTO };
  }

  if (!fiscal) {
    return { enabled: false, reason: SIN_COMPROBANTE };
  }

  if (!online) {
    return { enabled: false, reason: SIN_INTERNET };
  }

  return {
    enabled: true,
    reason: "Emite una nota de crédito en el servidor y encola la devolución como solicitud.",
  };
}

/**
 * Completa una venta en conflicto o rechazada: rearma la orden local y su fila
 * del outbox para que el ciclo existente vuelva a empujar la MISMA orden (S16).
 *
 * No crea una orden nueva ni cambia la clave de idempotencia: el backend
 * responde la orden que ya existe. Si algo falla (orden fuera de estado, fila
 * del outbox ausente o en `done`), la transaccion revierte y no queda nada a
 * medias.
 */
export function completarVenta(driver: SqlDriver, orderId: string, now: string): LocalOrder {
  const at = canonical(now);
  assertTexto(orderId, "orderId");

  return driver.transaction(() => {
    const orden = getLocalOrder(driver, orderId);

    if (orden === null) {
      throw new Error(`la venta ${orderId} no existe`);
    }

    if (tieneDevolucion(driver, orderId)) {
      throw new Error(YA_ANULADA);
    }

    if (orden.status !== "conflict" && orden.status !== "rejected") {
      throw new Error(
        `Solo se puede completar una venta en conflicto o rechazada (estado actual: ${orden.status})`,
      );
    }

    rearmConflict(driver, orderId, at);
    setOrderStatus(driver, orderId, "pending");

    const actualizada = getLocalOrder(driver, orderId);

    if (actualizada === null) {
      throw new Error(`la venta ${orderId} no se pudo recargar tras completar`);
    }

    return actualizada;
  });
}

export interface SustituirLineaInput {
  orderId: string;
  /** Linea original a reemplazar, por producto + lote. */
  from: { productId: string; lote?: string };
  /** Producto + lote del cache local que la reemplaza, con su cantidad entera. */
  to: { productId: string; lote?: string; qty: number };
  now: string;
}

interface ProductoCache {
  productId: string;
  lote: string;
  barCode: string | null;
  name: string;
  price: number;
}

interface LineaLocal {
  productId: string;
  lote: string;
  qty: number;
  price: number;
  total: number;
}

/**
 * Sustituye una linea (producto + lote) por otra del cache local (S17).
 *
 * Todo pasa en UNA transaccion:
 * - rechaza si la venta tiene comprobante fiscal o no esta en conflicto/rechazada;
 * - toma el precio del reemplazo de `product_cache` (no se inventa);
 * - cambia `order_item_local`, retira el movimiento de stock viejo y crea el
 *   nuevo con el id del esquema (`mov:<orderId>:<productId>:<lote>`);
 * - recalcula `order_local.total` sumando las lineas;
 * - actualiza el payload del outbox para que el reenvio lleve la linea nueva;
 * - rearma la orden y su fila del outbox.
 */
export function sustituirLinea(driver: SqlDriver, input: SustituirLineaInput): LocalOrder {
  const at = canonical(input?.now);
  const orderId = assertTexto(input?.orderId, "orderId");
  const fromProductId = assertTexto(input?.from?.productId, "from.productId");
  const fromLote = input?.from?.lote ?? "";
  const toProductId = assertTexto(input?.to?.productId, "to.productId");
  const toLote = input?.to?.lote ?? "";
  const qty = input?.to?.qty;

  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error(`la cantidad del reemplazo tiene que ser un entero positivo, llego ${qty}`);
  }

  return driver.transaction(() => {
    const orden = getLocalOrder(driver, orderId);

    if (orden === null) {
      throw new Error(`la venta ${orderId} no existe`);
    }

    if (tieneDevolucion(driver, orderId)) {
      throw new Error(YA_ANULADA);
    }

    if (hasFiscalReceipt(orden)) {
      throw new Error(
        "La venta tiene comprobante fiscal: no se puede sustituir un producto; hay que anular con devolución.",
      );
    }

    if (orden.status !== "conflict" && orden.status !== "rejected") {
      throw new Error(
        `Solo se puede sustituir en una venta en conflicto o rechazada (estado actual: ${orden.status})`,
      );
    }

    const lineaVieja = orden.items.find(
      (linea) => linea.productId === fromProductId && linea.lote === fromLote,
    );

    if (lineaVieja === undefined) {
      throw new Error(`La venta ${orderId} no tiene una línea de ${fromProductId}/${fromLote}`);
    }

    const yaExiste = orden.items.some(
      (linea) =>
        linea.productId === toProductId &&
        linea.lote === toLote &&
        !(linea.productId === fromProductId && linea.lote === fromLote),
    );

    if (yaExiste) {
      throw new Error(`La venta ${orderId} ya tiene una línea de ${toProductId}/${toLote}`);
    }

    const producto = buscarProductoCache(driver, toProductId, toLote);

    if (producto === null) {
      throw new Error(`El producto ${toProductId}/${toLote} no está en el catálogo local`);
    }

    if (!Number.isInteger(producto.price) || producto.price < 0) {
      throw new Error(`El precio de ${toProductId}/${toLote} no es un entero en unidades menores`);
    }

    const nuevoTotalLinea = qty * producto.price;

    driver.run(
      "DELETE FROM order_item_local WHERE order_id = ? AND product_id = ? AND lote = ?",
      [orderId, fromProductId, fromLote],
    );
    driver.run(
      "INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)",
      [orderId, toProductId, toLote, qty, producto.price, nuevoTotalLinea],
    );

    // El movimiento viejo se retira: si quedara, el stock efectivo seguiria
    // descontando un producto que ya no esta en la venta. El nuevo usa el id que
    // fija el esquema, asi que un doble clic no duplica el descuento.
    driver.run("DELETE FROM stock_movement_local WHERE id = ?", [
      `mov:${orderId}:${fromProductId}:${fromLote}`,
    ]);
    driver.run(
      `INSERT INTO stock_movement_local (id, product_id, lote, delta, reason, order_id, created_at, synced_at)
       VALUES (?, ?, ?, ?, 'sale', ?, ?, NULL)`,
      [`mov:${orderId}:${toProductId}:${toLote}`, toProductId, toLote, -qty, orderId, at],
    );

    const total = sumarLineas(driver, orderId);
    driver.run("UPDATE order_local SET total = ? WHERE id = ?", [total, orderId]);

    const cambioPayload = {
      fromProductId,
      fromLote,
      toProductId,
      toLote,
      qty,
      producto,
      totalMinor: total,
    };
    const filaOutbox = driver.get<{ seq: number; payloadJson: string }>(
      `SELECT seq, payload_json AS payloadJson
         FROM outbox
        WHERE entity_id = ? AND kind = 'order.created'
        ORDER BY seq ASC LIMIT 1`,
      [orderId],
    );

    if (filaOutbox === undefined) {
      throw new Error(`la venta ${orderId} no tiene una fila order.created en el outbox`);
    }

    const payloadOutbox = actualizarPayload(
      driver,
      parsearPayload(openField(driver, filaOutbox.payloadJson)),
      cambioPayload,
    );

    if (esRegistro(orden.payload)) {
      const payloadOrden = actualizarPayload(driver, clonar(orden.payload), cambioPayload);
      driver.run("UPDATE order_local SET payload_json = ? WHERE id = ?", [
        sealField(driver, JSON.stringify(payloadOrden)),
        orderId,
      ]);
    }

    driver.run("UPDATE outbox SET payload_json = ? WHERE seq = ?", [
      sealField(driver, JSON.stringify(payloadOutbox)),
      filaOutbox.seq,
    ]);

    // El arqueo se calcula sobre cash_movement_local: si el total cambio y la
    // caja no, el turno muestra una diferencia fantasma al cerrar.
    actualizarCajaDeLaVenta(driver, orderId, orden.sesionCajaId, orden.rate, payloadOutbox, at);

    rearmConflict(driver, orderId, at);
    setOrderStatus(driver, orderId, "pending");

    const actualizada = getLocalOrder(driver, orderId);

    if (actualizada === null) {
      throw new Error(`la venta ${orderId} no se pudo recargar tras sustituir`);
    }

    return actualizada;
  });
}

/** Reescribe los movimientos de venta de la orden con los pagos del payload nuevo. */
function actualizarCajaDeLaVenta(
  driver: SqlDriver,
  orderId: string,
  sesionCajaId: string,
  rate: string,
  payloadOutbox: unknown,
  now: string,
): void {
  const modelo =
    esRegistro(payloadOutbox) && esRegistro(payloadOutbox.order)
      ? payloadOutbox.order
      : payloadOutbox;

  if (!esRegistro(modelo) || !Array.isArray(modelo.payments)) {
    return;
  }

  const tasa = Number(rate);
  const agregados = new Map<string, { metodo: string; moneda: string; montoOriginal: number; montoVes: number }>();

  for (const crudo of modelo.payments) {
    if (!esRegistro(crudo)) {
      throw new Error("El payload de la venta trae un pago que no es un objeto");
    }

    const metodoCrudo = texto(crudo.method) ?? texto(crudo.metodo);

    if (metodoCrudo === null) {
      throw new Error("El payload de la venta trae un pago sin metodo");
    }

    const monto = montoDePago(crudo);

    if (monto === null) {
      throw new Error("El payload de la venta trae un pago sin monto");
    }

    const moneda = monedaDePago(metodoCrudo, crudo.currency, crudo.moneda);
    const montoOriginal = Math.round(monto * 100);
    let montoVes: number;

    if (moneda.trim().toUpperCase() === "VES") {
      montoVes = montoOriginal;
    } else {
      if (!Number.isFinite(tasa) || tasa <= 0) {
        throw new Error(`la tasa de la venta no es valida para recalcular la caja: ${rate}`);
      }

      montoVes = Math.round(monto * tasa * 100);
    }

    const clave = `${metodoCrudo}\u0000${moneda}`;
    const actual = agregados.get(clave);

    if (actual === undefined) {
      agregados.set(clave, { metodo: metodoCrudo, moneda, montoOriginal, montoVes });
    } else {
      actual.montoOriginal += montoOriginal;
      actual.montoVes += montoVes;
    }
  }

  driver.run("DELETE FROM cash_movement_local WHERE order_id = ? AND tipo = 'venta'", [orderId]);

  for (const movimiento of agregados.values()) {
    addCashMovement(driver, {
      sesionCajaId,
      orderId,
      tipo: "venta",
      metodo: movimiento.metodo,
      moneda: movimiento.moneda,
      montoOriginal: movimiento.montoOriginal,
      montoVes: movimiento.montoVes,
      tasa: rate,
      deviceTime: now,
    });
  }
}

function parsearPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("El payload guardado en el outbox no es JSON válido: no se puede reenviar");
  }
}

function actualizarPayload(
  driver: SqlDriver,
  payloadCrudo: unknown,
  cambio: {
    fromProductId: string;
    fromLote: string;
    toProductId: string;
    toLote: string;
    qty: number;
    producto: ProductoCache;
    totalMinor: number;
  },
): unknown {
  if (!esRegistro(payloadCrudo)) {
    throw new Error("El payload de la venta no es un objeto: no se puede actualizar para reenviar");
  }

  const payload = clonar(payloadCrudo) as Record<string, unknown>;

  const contieneModelo = esRegistro(payload.order);
  const modelo = contieneModelo ? (payload.order as Record<string, unknown>) : payload;
  const medicaciones = Array.isArray(modelo.medications) ? modelo.medications : [];

  if (medicaciones.length === 0) {
    throw new Error("El payload de la venta no trae líneas: no se puede sustituir en el reenvío");
  }

  const indice = medicaciones.findIndex((cruda) => {
    const linea = esRegistro(cruda) ? cruda : null;

    if (linea === null) {
      return false;
    }

    const resuelta = resolverLineaDePayload(driver, linea);

    return (
      resuelta !== null &&
      resuelta.productId === cambio.fromProductId &&
      resuelta.lote === cambio.fromLote
    );
  });

  if (indice < 0) {
    throw new Error(
      "No se encontró la línea original en el payload de la venta: no se puede reenviar",
    );
  }

  const original = medicaciones[indice] as Record<string, unknown>;
  const nueva: Record<string, unknown> = {
    ...original,
    barCode: cambio.producto.barCode ?? "",
    name: cambio.producto.name,
    // El payload viaja en unidades mayores; la base local en menores. La
    // conversion es exacta porque el precio local es un entero de centimos.
    price: cambio.producto.price / 100,
    quantity: cambio.qty,
  };

  if (cambio.toLote === "") {
    delete nueva.lote;
  } else {
    nueva.lote = cambio.toLote;
  }

  if ("productId" in original) {
    nueva.productId = cambio.toProductId;
  }

  if ("product_id" in original) {
    nueva.product_id = cambio.toProductId;
  }

  if ("total" in original) {
    nueva.total = (cambio.qty * cambio.producto.price) / 100;
  }

  modelo.medications = medicaciones.map((linea, i) => (i === indice ? nueva : linea));

  const totalMayor = cambio.totalMinor / 100;

  if ("totalreal" in modelo) {
    modelo.totalreal = totalMayor;
  }

  if ("totalsystem" in modelo) {
    modelo.totalsystem = totalMayor;
  }

  actualizarPagos(modelo, totalMayor);

  return payload;
}

/**
 * Los pagos del payload tienen que sumar el total nuevo o el reenvio descuadra el
 * cobro: con un solo pago se fija su monto; con varios se ajusta el ultimo.
 */
function actualizarPagos(modelo: Record<string, unknown>, totalMayor: number): void {
  const pagos = Array.isArray(modelo.payments) ? modelo.payments : [];

  if (pagos.length === 0) {
    throw new Error(
      "El payload de la venta no trae pagos: no se puede sustituir el total sin descuadrar el cobro",
    );
  }

  let acumulado = 0;

  for (let i = 0; i < pagos.length - 1; i += 1) {
    const monto = montoDePago(pagos[i]);

    if (monto === null) {
      throw new Error("El payload de la venta trae un pago sin monto: no se puede repartir el total");
    }

    acumulado += monto;
  }

  const ultimo = pagos[pagos.length - 1] as unknown;

  if (montoDePago(ultimo) === null) {
    throw new Error("El payload de la venta trae un pago sin monto: no se puede repartir el total");
  }

  const pago = ultimo as Record<string, unknown>;
  const campo = "amount" in pago ? "amount" : "monto";

  // En centimos y de vuelta a unidades mayores: el reenvio no arrastra la basura
  // de la coma flotante.
  pago[campo] = Math.round((totalMayor - acumulado) * 100) / 100;
}

function montoDePago(pago: unknown): number | null {
  if (!esRegistro(pago)) {
    return null;
  }

  const valor = pago.amount ?? pago.monto;
  const numero = typeof valor === "string" ? Number(valor.trim() || Number.NaN) : valor;

  return typeof numero === "number" && Number.isFinite(numero) ? numero : null;
}

function resolverLineaDePayload(
  driver: SqlDriver,
  linea: Record<string, unknown>,
): { productId: string; lote: string } | null {
  const lotePedido = texto(linea.lote) ?? "";
  const explicito = texto(linea.productId) ?? texto(linea.product_id);

  if (explicito !== null) {
    return { productId: explicito, lote: lotePedido };
  }

  const barCode = normalizeBarcode(linea.barCode ?? linea.barcode);

  if (barCode === "") {
    return null;
  }

  const filas = driver.all<{ productId: string; lote: string }>(
    `SELECT product_id AS productId, lote
       FROM product_cache WHERE bar_code = ? ORDER BY lote ASC`,
    [barCode],
  );

  if (filas.length === 0) {
    return null;
  }

  const elegida =
    lotePedido === ""
      ? filas[0]
      : filas.find((fila) => fila.lote === lotePedido) ?? filas[0];

  return {
    productId: elegida.productId,
    lote: lotePedido === "" ? elegida.lote : lotePedido,
  };
}

function buscarProductoCache(
  driver: SqlDriver,
  productId: string,
  lote: string,
): ProductoCache | null {
  const fila = driver.get<ProductoCache>(
    `SELECT product_id AS productId, lote, bar_code AS barCode, name, price
       FROM product_cache WHERE product_id = ? AND lote = ?`,
    [productId, lote],
  );

  return fila === undefined ? null : { ...fila };
}

function sumarLineas(driver: SqlDriver, orderId: string): number {
  const fila = driver.get<{ total: number | bigint | null }>(
    "SELECT COALESCE(sum(total), 0) AS total FROM order_item_local WHERE order_id = ?",
    [orderId],
  );
  const total = typeof fila?.total === "bigint" ? Number(fila.total) : (fila?.total ?? 0);

  if (!Number.isInteger(total)) {
    throw new Error(`el total de la venta ${orderId} no es un entero en unidades menores`);
  }

  return total;
}

function textoNoVacio(valor: unknown): boolean {
  return typeof valor === "string" && valor.trim() !== "";
}

function texto(valor: unknown): string | null {
  if (typeof valor !== "string") {
    return null;
  }

  const limpio = valor.trim();

  return limpio === "" ? null : limpio;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function clonar(valor: unknown): unknown {
  return JSON.parse(JSON.stringify(valor));
}

function assertTexto(valor: unknown, campo: string): string {
  if (typeof valor !== "string" || valor.trim() === "") {
    throw new Error(`sustituirLinea necesita ${campo} no vacio`);
  }

  return valor.trim();
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en la salida de la bandeja: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
