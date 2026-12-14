import test from "node:test";
import assert from "node:assert/strict";

import { upsertProducts } from "../lib/repos/catalog.ts";
import { loadArqueo } from "../lib/repos/cash-ledger.ts";
import { saveLease } from "../lib/repos/lease.ts";
import { setMeta } from "../lib/repos/meta.ts";
import { getLocalOrder } from "../lib/repos/orders.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";

// Handlers locales del POS offline (S1, S2, S6, S11 / casos A1, A5, D12 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Cada handler escribe en la base del turno con las funciones de los repositorios
// (T4) y, cuando la operacion tiene que viajar al backend, encola en el outbox con
// el id de la entidad como clave de idempotencia (§7.2). Nada de esto habla por
// red: lo que el POS cobra sin internet se guarda local primero (A5).
//
// Las pruebas usan una base temporal REAL porque lo que se juzga es el estado que
// queda escrito (orden, caja, stock y outbox), no una llamada.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

/** Request offline contra la base de la prueba. */
function pedido(driver, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    params: {},
    body: null,
    ...overrides,
  };
}

/** ModelOrder tal como lo arma `buildModelOrder` del POS: montos en unidades mayores. */
function modeloOrden(overrides = {}) {
  return {
    date: "2026-01-01T09:59:00.000Z",
    id: "ORD-0001",
    idAgent: "agente-1",
    idPharmacy: "farm-1",
    medications: [
      { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 2, lote: "L1", vat: 0 },
    ],
    totalreal: 12.34,
    totalsystem: 12.34,
    rate: 36.5,
    payments: [{ method: "cash", amount: 12.34, currency: "USD" }],
    client: { documento: "V-12345678", name: "Cliente Prueba" },
    saleStatus: "Completed",
    saleType: "Local",
    ...overrides,
  };
}

/** La venta llega como `[order]`: es el cuerpo exacto de `submitOrder`. */
function cuerpoVenta(overrides = {}) {
  return [modeloOrden(overrides)];
}

function producto(productId, barCode, lote, stockServer) {
  return {
    productId,
    pharmacyId: "farm-1",
    lote,
    barCode,
    name: `Producto ${productId}`,
    price: 617,
    basePrice: 500,
    stockServer,
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
  };
}

function leaseAbierto(overrides = {}) {
  return {
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agentId: "agente-1",
    pharmacyId: "farm-1",
    serieFiscal: "00",
    openedAt: "2026-01-01T09:00:00.000Z",
    expiresAt: "2026-01-01T17:00:00.000Z",
    maxOfflineHours: 8,
    signature: "firma-de-prueba",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: "2026-01-01T09:00:00.000Z",
    ...overrides,
  };
}

function filasOutbox(driver) {
  return driver.all(
    `SELECT seq, kind, entity_id AS entityId, idempotency_key AS idempotencyKey, state, payload_json AS payloadJson
       FROM outbox ORDER BY seq ASC`,
  );
}

/* ------------------------------------------------------------------ */
/* Venta                                                               */
/* ------------------------------------------------------------------ */

// A5/S2: sin red la venta se guarda local primero. La respuesta es la que el POS
// muestra en el aviso ("la orden se guardo local") y trae el id para el ticket.
test("order.created guarda la venta, el cobro y el stock en local (S2, A5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-venta");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: cuerpoVenta(),
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    success: true,
    offline: true,
    orderId: "ORD-0001",
    message: "guardada local",
  });

  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.sesionCajaId, "ses-1");
  assert.equal(orden.agentId, "agente-1");
  assert.equal(orden.status, "pending", "la venta nace pendiente de sincronizar");
  // El API trabaja en unidades mayores; la base local en unidades menores.
  assert.equal(orden.total, 1234);
  assert.equal(orden.currency, "USD");
  assert.equal(orden.rate, "36.5");
  assert.equal(orden.items.length, 1);
  assert.equal(orden.items[0].productId, "prod-1");
  assert.equal(orden.items[0].lote, "L1");
  assert.equal(orden.items[0].qty, 2);
  assert.equal(orden.items[0].price, 617);

  // `node:sqlite` devuelve objetos sin prototipo: se comparan sus campos.
  const caja = driver.get(
    `SELECT metodo, moneda, monto_original AS montoOriginal, monto_ves AS montoVes
       FROM cash_movement_local`,
  );
  assert.deepEqual({ ...caja }, { metodo: "cash", moneda: "USD", montoOriginal: 1234, montoVes: 45041 });

  const stock = driver.get(
    "SELECT product_id AS productId, lote, delta, order_id AS orderId FROM stock_movement_local",
  );
  assert.deepEqual({ ...stock }, { productId: "prod-1", lote: "L1", delta: -2, orderId: "ORD-0001" });
});

// §7.2/D12: el id de la orden ES la clave de idempotencia. Una operacion por
// venta, con el id como clave, para que el reintento del backend no la duplique.
test("order.created encola exactamente una operacion con el id de la orden (§7.2, D12)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-outbox");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/orders/local", body: cuerpoVenta(), params: { sesion_caja_id: "ses-1" } }),
  );

  const filas = filasOutbox(driver);
  assert.equal(filas.length, 1, "una sola operacion encolada");
  assert.equal(filas[0].kind, "order.created");
  assert.equal(filas[0].entityId, "ORD-0001");
  assert.equal(filas[0].idempotencyKey, "ORD-0001");
  assert.equal(filas[0].state, "pending");
  assert.equal(JSON.parse(filas[0].payloadJson).order.id, "ORD-0001");
});

// D12: doble clic en cobrar. La segunda peticion devuelve lo mismo y no escribe
// nada nuevo: ni orden repetida, ni doble descuento de stock, ni segunda fila.
test("la misma venta dos veces no duplica nada (D12)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-doble");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  const cuerpo = cuerpoVenta();

  const primera = await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/insertorder", body: cuerpo, params: { sesion_caja_id: "ses-1" } }),
  );
  const segunda = await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/insertorder", body: cuerpo, params: { sesion_caja_id: "ses-1" } }),
  );

  assert.equal(primera.status, 201);
  assert.deepEqual(segunda, primera);

  assert.equal(driver.get("SELECT count(*) AS total FROM order_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM order_item_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM stock_movement_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 1);
});

// Una venta sin id no tiene clave de idempotencia: guardarla dejaria una orden que
// no se puede reenviar sin duplicar. Se rechaza antes de escribir nada.
test("una venta sin id se rechaza sin escribir nada", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sin-id");

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [{ ...modeloOrden(), id: "" }],
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(driver.get("SELECT count(*) AS total FROM order_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

// A1/A4: sin turno no hay donde guardar la venta. Ni sesion en el body ni lease
// local: se avisa con un codigo, no se escribe una orden huerfana.
test("una venta sin turno abierto no se guarda (A1, A4)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sin-turno");

  const res = await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/insertorder", body: cuerpoVenta() }),
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "NO_SESSION");
  assert.equal(driver.get("SELECT count(*) AS total FROM order_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

// D8: la linea se ata al producto del cache (producto + lote reales) para que el
// stock efectivo hable del mismo libro. Si el codigo no esta en el cache, se usa
// el codigo normalizado y la venta no se pierde.
test("las lineas se resuelven contra el cache y caen al codigo de barras (D8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-lineas");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10), producto("prod-1", "7590001", "L2", 4)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [
        modeloOrden({
          medications: [
            // Con lote: se ata al lote del cache.
            { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 1, lote: "L2" },
            // Sin cache: cae al codigo de barras normalizado.
            { barCode: " 7590002 ", name: "Producto suelto", price: 3.5, quantity: 1 },
          ],
          totalreal: 9.67,
        }),
      ],
    }),
  );

  assert.equal(res.status, 201);
  const lineas = driver
    .all("SELECT product_id AS productId, lote FROM order_item_local ORDER BY product_id ASC, lote ASC")
    .map((fila) => ({ ...fila }));
  assert.deepEqual(lineas, [
    { productId: "7590002", lote: "" },
    { productId: "prod-1", lote: "L2" },
  ]);
});

/* ------------------------------------------------------------------ */
/* Caja y arqueo                                                       */
/* ------------------------------------------------------------------ */

// S6: los movimientos de caja del turno se guardan en local y se encolan. El
// arqueo se calcula despues sobre este libro, no sobre la red.
test("transaccion guarda el movimiento de caja y lo encola (S6)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-transaccion");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: {
        tipo: "gasto",
        metodo: "efectivo",
        moneda: "VES",
        monto_original: 10.5,
        monto_ves: 383.25,
        tasa: "36.5000",
        device_time: NOW,
      },
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.offline, true);

  const movimiento = driver.get(
    `SELECT id, sesion_caja_id AS sesionCajaId, tipo, metodo, moneda,
            monto_original AS montoOriginal, monto_ves AS montoVes, device_time AS deviceTime
       FROM cash_movement_local`,
  );
  assert.equal(movimiento.sesionCajaId, "ses-1", "el turno sale del lease");
  assert.equal(movimiento.tipo, "gasto");
  assert.equal(movimiento.montoOriginal, 1050);
  assert.equal(movimiento.montoVes, 38325);
  assert.equal(movimiento.deviceTime, NOW);
  assert.equal(res.body.movementId, movimiento.id);

  const filas = filasOutbox(driver);
  assert.equal(filas.length, 1);
  assert.equal(filas[0].kind, "transaccion");
  assert.equal(filas[0].entityId, movimiento.id);
  assert.equal(filas[0].idempotencyKey, movimiento.id);
});

// C3/§8: el arqueo se calcula y se guarda local tal cual, con su diferencia. Se
// sube con el cierre, asi que NO se encola solo.
test("arqueo guarda el conteo local sin encolar nada (C3)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-arqueo");
  saveLease(driver, leaseAbierto());

  const conteo = { efectivo: { VES: 1000 }, observacion: "faltan 50" };
  const diferencia = { VES: -50 };

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: conteo, diferencia },
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.sesionCajaId, "ses-1");

  const guardado = loadArqueo(driver, "ses-1");
  assert.deepEqual(guardado.conteoFisico, conteo);
  assert.deepEqual(guardado.diferencia, diferencia);
  assert.equal(filasOutbox(driver).length, 0);
});

/* ------------------------------------------------------------------ */
/* Lecturas                                                            */
/* ------------------------------------------------------------------ */

// A3/S6: sin red la sesion sale del lease firmado al abrir turno (§9).
test("session devuelve el lease del turno (A3, §9)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sesion");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }));

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.offline, true);
  assert.equal(res.body.data.sesion.sesionCajaId, "ses-1");
  assert.equal(res.body.data.sesion.agentId, "agente-1");
  assert.equal(res.body.data.sesion.status, "open");
});

// A1: nunca hubo login. No hay lease que devolver y el POS tiene que bloquear,
// no operar con una sesion inventada.
test("session sin lease no inventa un turno (A1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sesion-vacia");

  const res = await handleOfflineRequest(pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }));

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "NO_SESSION");
});

// §6.1: el catalogo sale del cache con el stock EFECTIVO (servidor menos ventas
// locales pendientes). Nunca el valor del servidor solo: se venderia dos veces el
// mismo frasco.
test("catalog lee del cache con stock efectivo (§6.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-catalogo");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  await handleOfflineRequest(
    pedido(driver, { path: "/admin/Orders/insertorder", body: cuerpoVenta(), params: { sesion_caja_id: "ses-1" } }),
  );

  const porCodigo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor",
      method: "GET",
      params: { barCode: "7590001" },
    }),
  );

  assert.equal(porCodigo.status, 200);
  assert.equal(porCodigo.body.products.length, 1);
  assert.equal(porCodigo.body.products[0].productId, "prod-1");
  assert.equal(porCodigo.body.products[0].lote, "L1");
  assert.equal(porCodigo.body.products[0].effectiveStock, 8, "10 del server menos las 2 que se vendieron local");

  const porProducto = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor",
      method: "GET",
      params: { product_id: "prod-1" },
    }),
  );
  assert.equal(porProducto.status, 200);
  assert.equal(porProducto.body.products[0].effectiveStock, 8);
});

// D1/D2: la tasa es la congelada al abrir turno. Sin tasa cacheada no se convierte
// nada: se avisa que hace falta internet en vez de inventar un cambio.
test("rate devuelve la tasa congelada y avisa si no hay (D1, D2)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tasa");
  setMeta(driver, "rate", "36.5000");

  const res = await handleOfflineRequest(pedido(driver, { path: "/Rate", method: "GET", body: { Moneda: "USD" } }));

  assert.equal(res.status, 200);
  assert.equal(res.body.tipocambio, 36.5);
  assert.equal(res.body.offline, true);

  const vacia = await openBaseDePrueba(t, "dispatch-tasa-vacia");
  const sinTasa = await handleOfflineRequest(pedido(vacia, { path: "/Rate", method: "GET", body: {} }));
  assert.equal(sinTasa.status, 503);
  assert.equal(sinTasa.body.code, "NEEDS_INTERNET");
});

/* ------------------------------------------------------------------ */
/* Lo que necesita internet                                            */
/* ------------------------------------------------------------------ */

// §8: lo que no tiene handler se responde con un codigo explicito para que la UI
// diga "esta operacion necesita internet" en vez de fallar en silencio.
test("una ruta sin handler local responde 503 NEEDS_INTERNET (§8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sin-handler");

  const res = await handleOfflineRequest(
    pedido(driver, { path: "/admin/sesiones/cierre", body: { sesion_caja_id: "ses-1" } }),
  );

  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {
    success: false,
    offline: true,
    code: "NEEDS_INTERNET",
    message: "Esta operación necesita internet",
  });
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});
