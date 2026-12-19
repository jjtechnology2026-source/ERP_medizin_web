import test from "node:test";
import assert from "node:assert/strict";

import { pbkdf2Sync } from "node:crypto";
import { saveAgent } from "../lib/repos/agent-cache.ts";
import { upsertProducts } from "../lib/repos/catalog.ts";
import { addCashMovement, loadArqueo } from "../lib/repos/cash-ledger.ts";
import { readTraySnapshot } from "./status.ts";
import { saveLease } from "../lib/repos/lease.ts";
import { setMeta } from "../lib/repos/meta.ts";
import { getLocalOrder } from "../lib/repos/orders.ts";
import { permitsFromSession } from "../lib/pending-items.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";
import { openField } from "../lib/db/field-crypto.ts";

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
const PIN = "1234";

/** Verificador PBKDF2 tal como lo emite el backend en el lease (S18). */
function verifierDePin(pin = PIN) {
  const salt = Buffer.from("sal-de-16-bytesX", "utf8");
  const hash = pbkdf2Sync(pin, salt, 210_000, 32, "sha256");
  return `pbkdf2-sha256$210000$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/** Cachea el agente del turno con su PIN verificable offline (S18). */
function configurarPin(driver, pinHash = verifierDePin()) {
  saveAgent(driver, {
    id: AGENT.id,
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta"],
    pinHash,
    cachedAt: "2026-01-01T09:00:00.000Z",
  });
}

/** Estado completo de las tablas que una salida rechazada no debe tocar. */
function estadoBase(driver) {
  return {
    ordenes: driver
      .all("SELECT id, status, last_error AS lastError FROM order_local ORDER BY id")
      .map((fila) => ({ ...fila })),
    outbox: driver
      .all("SELECT seq, state, attempts, entity_id AS entityId FROM outbox ORDER BY seq")
      .map((fila) => ({ ...fila })),
    stock: driver.get("SELECT count(*) AS total FROM stock_movement_local").total,
    caja: driver.get("SELECT count(*) AS total FROM cash_movement_local").total,
    lineas: driver
      .all("SELECT order_id AS orderId, product_id AS productId, qty FROM order_item_local ORDER BY order_id, product_id, lote")
      .map((fila) => ({ ...fila })),
  };
}

/** Request offline contra la base de la prueba. */
function pedido(driver, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    params: {},
    body: null,
    permits: ["accounting.cash"],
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

function producto(productId, barCode, lote, stockServer, controlled = undefined) {
  return {
    productId,
    pharmacyId: "farm-1",
    lote,
    barCode,
    name: `Producto ${productId}`,
    price: 617,
    basePrice: 500,
    stockServer,
    ...(controlled === undefined ? {} : { controlled }),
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
    id: "ORD-0001",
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
  assert.equal(JSON.parse(openField(driver, filas[0].payloadJson)).order.id, "ORD-0001");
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
// stock efectivo hable del mismo libro. Un codigo que no esta en el cache no se
// agrega a ciegas: se rechaza pidiendo busqueda/refresco.
test("las lineas se resuelven contra el cache y rechazan el codigo sin catalogo (D8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-lineas");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10), producto("prod-1", "7590001", "L2", 4)]);

  const conCache = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [
        modeloOrden({
          medications: [
            // Con lote: se ata al lote del cache.
            { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 1, lote: "L2" },
          ],
          totalreal: 6.17,
        }),
      ],
    }),
  );

  assert.equal(conCache.status, 201);
  const lineas = driver
    .all("SELECT product_id AS productId, lote FROM order_item_local ORDER BY product_id ASC, lote ASC")
    .map((fila) => ({ ...fila }));
  assert.deepEqual(lineas, [{ productId: "prod-1", lote: "L2" }]);

  const sinCache = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [
        modeloOrden({
          id: "ORD-SIN-CACHE",
          confirmStockZero: true,
          medications: [{ barCode: " 7590002 ", name: "Producto suelto", price: 3.5, quantity: 1 }],
          totalreal: 3.5,
        }),
      ],
    }),
  );

  assert.equal(sinCache.status, 409);
  assert.equal(sinCache.body.code, "CATALOG_MISSING");
  assert.equal(driver.get("SELECT count(*) AS total FROM order_local WHERE id = 'ORD-SIN-CACHE'").total, 0);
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
  // S1: el cuerpo que viaja al backend lleva el id determinista para que un
  // reintento tras perder la respuesta no duplique el movimiento.
  const payload = JSON.parse(openField(driver, filas[0].payloadJson));
  assert.equal(payload.id, movimiento.id);
  assert.equal(payload.client_op_id, movimiento.id);
  // Contrato real de CreateTransaccionCajaDto (enums PascalCase y campos del backend).
  assert.equal(payload.caja_id, "caja-1");
  assert.equal(payload.tipo, "Gasto");
  assert.equal(payload.moneda, "VES");
  assert.equal(payload.monto_original, 10.5);
  assert.equal(payload.tasa_cambio, 36.5);
  assert.equal(payload.metodo_pago, "Efectivo");
});

// C8/S23: el traspaso de efectivo entre cajas no se hace offline. Se rechaza con
// motivo explícito y no queda ni movimiento ni fila en la cola.
test("traspaso y tipos desconocidos se rechazan sin movimiento local (C8, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-transaccion-traspaso");
  saveLease(driver, leaseAbierto());

  const traspaso = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: {
        tipo: "traspaso",
        metodo: "efectivo",
        moneda: "VES",
        monto_original: 10,
        monto_ves: 365,
        tasa: "36.5",
      },
    }),
  );
  assert.equal(traspaso.status, 409);
  assert.equal(traspaso.body.success, false);
  assert.equal(traspaso.body.offline, true);
  assert.equal(traspaso.body.code, "TRASPASO_NOT_ALLOWED_OFFLINE");
  assert.match(traspaso.body.message, /traspaso/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);

  const desconocido = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: {
        tipo: "tipo_inventado",
        metodo: "efectivo",
        moneda: "VES",
        monto_original: 10,
        monto_ves: 365,
        tasa: "36.5",
      },
    }),
  );
  assert.equal(desconocido.status, 400);
  assert.equal(desconocido.body.success, false);
  assert.equal(desconocido.body.offline, true);
  assert.equal(desconocido.body.code, "UNSUPPORTED_TRANSACTION_TYPE");
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

// C3/S24: el arqueo se calcula y se guarda local tal cual, con su diferencia, y
// se encola en la MISMA transaccion que lo guarda. La respuesta expone el
// esperado del libro local para que el cajero vea los mismos numeros sin red.
test("arqueo se encola una sola vez y devuelve expectedTotals del libro local (C3, S24)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-arqueo");
  saveLease(driver, leaseAbierto());
  addCashMovement(driver, {
    sesionCajaId: "ses-1",
    orderId: "ORD-0001",
    tipo: "venta",
    metodo: "efectivo",
    moneda: "VES",
    montoOriginal: 10000,
    montoVes: 10000,
    tasa: "36.5",
    deviceTime: NOW,
  });
  addCashMovement(driver, {
    sesionCajaId: "ses-1",
    orderId: "ORD-0002",
    tipo: "venta",
    metodo: "efectivo",
    moneda: "USD",
    montoOriginal: 1000,
    montoVes: 36500,
    tasa: "36.5",
    deviceTime: NOW,
  });

  const conteo = { efectivo_ves: 100, efectivo_usd: 0, tarjeta_ves: 0, tarjeta_usd: 0, otros_ves: 0, otros_usd: 0 };
  const diferencia = { VES: -50 };

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: conteo, diferencia, observaciones: "faltan 50" },
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.sesionCajaId, "ses-1");
  assert.deepEqual(JSON.parse(JSON.stringify(res.body.expectedTotals)), {
    sesionCajaId: "ses-1",
    lines: [
      { metodo: "efectivo", moneda: "USD", count: 1, montoOriginal: 1000, montoVes: 36500 },
      { metodo: "efectivo", moneda: "VES", count: 1, montoOriginal: 10000, montoVes: 10000 },
    ],
    byMoneda: [
      { moneda: "USD", count: 1, montoOriginal: 1000, montoVes: 36500 },
      { moneda: "VES", count: 1, montoOriginal: 10000, montoVes: 10000 },
    ],
    totalVes: 46500,
  });

  const guardado = loadArqueo(driver, "ses-1");
  assert.deepEqual(guardado.conteoFisico, conteo);
  assert.deepEqual(guardado.diferencia, diferencia);

  const filas = filasOutbox(driver);
  assert.equal(filas.length, 1);
  assert.equal(filas[0].kind, "arqueo");
  assert.equal(filas[0].state, "pending");
  assert.equal(filas[0].idempotencyKey, "arqueo:ses-1");
  assert.deepEqual(JSON.parse(openField(driver, filas[0].payloadJson)), {
    id: "arqueo:ses-1",
    client_op_id: "arqueo:ses-1",
    conteo_fisico: conteo,
    diferencia,
    observaciones: "faltan 50",
    sesion_caja_id: "ses-1",
  });

  // Un reintento del arqueo actualiza el conteo local pero NO duplica la fila.
  const reintento = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: conteo, diferencia, observaciones: "faltan 50" },
      now: "2026-01-01T10:05:00.000Z",
    }),
  );
  assert.equal(reintento.status, 201);
  const despues = filasOutbox(driver).filter((fila) => fila.kind === "arqueo");
  assert.equal(despues.length, 1);
  assert.equal(despues[0].seq, filas[0].seq);
});

/* ------------------------------------------------------------------ */
/* Z offline (S15, C9, T27)                                           */
/* ------------------------------------------------------------------ */

// S15/C9: sin red el Z de maquina fiscal captura primero la lectura de la maquina
// y despues el registro la reusa. Queda UNA fila `z.report` pendiente, contada en
// el snapshot como `zPending`.
test("Z offline de maquina fiscal guarda la captura y el registro en una sola fila (S15, C9)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-z-maquina");
  saveLease(driver, leaseAbierto());
  const maquina = { total: 2420, exento: 1000, base: 1210, iva: 210, doc_to: "844" };

  const captura = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports/captura-maquina",
      body: {
        fiscal_date: "2026-11-14",
        z_number_maquina: 42,
        fiscal_serial: "SER-1",
        sesion_caja_id: "ses-1",
        maquina,
      },
    }),
  );

  assert.equal(captura.status, 201);
  assert.equal(captura.body.success, true);

  const primeras = filasOutbox(driver);
  assert.equal(primeras.length, 1);
  assert.equal(primeras[0].kind, "z.report");
  assert.equal(primeras[0].state, "pending");
  const payloadCaptura = JSON.parse(openField(driver, primeras[0].payloadJson));
  assert.deepEqual(payloadCaptura.capturaMaquina.maquina, maquina);
  assert.equal(payloadCaptura.registro.origen, "maquina_fiscal");
  assert.equal(payloadCaptura.capturaMaquina.fiscal_serial, "SER-1");
  assert.equal(payloadCaptura.registro.fiscal_serial, "SER-1");
  assert.equal(payloadCaptura.registro.z_number, 42);
  assert.equal(readTraySnapshot(driver).counts.zPending, 1);

  // El registro online no trae `maquina` ni `fiscal_date`: la terminal los reusa
  // de la captura local para no perder la lectura que el backend guarda verbatim.
  const registro = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        z_number: 42,
        fiscal_serial: "SER-1",
        sesion_caja_id: "ses-1",
        origen: "maquina_fiscal",
      },
    }),
  );

  assert.equal(registro.status, 201);
  assert.equal(registro.body.success, true);
  assert.equal(registro.body.data.z_number, 42);
  assert.equal(registro.body.data.fiscal_date, "2026-11-14");
  assert.equal(registro.body.data.libro_estado, "Pendiente");
  assert.equal(registro.body.maquina_presente, true);

  const filas = filasOutbox(driver);
  assert.equal(filas.length, 1, "captura y registro comparten la misma fila");
  assert.equal(filas[0].seq, primeras[0].seq);
  const payload = JSON.parse(openField(driver, filas[0].payloadJson));
  assert.deepEqual(payload.capturaMaquina.maquina, maquina);
  assert.deepEqual(payload.registro.maquina, maquina);
  assert.equal(payload.registro.fiscal_date, "2026-11-14");
  assert.equal(payload.registro.origen, "maquina_fiscal");

  // Reintentar el registro no duplica el Z.
  const repetido = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        z_number: 42,
        fiscal_serial: "SER-1",
        sesion_caja_id: "ses-1",
        origen: "maquina_fiscal",
      },
    }),
  );
  assert.equal(repetido.status, 201);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'z.report'").total, 1);
});

// S15: POS80 y libro no tienen lectura de maquina. El origen viaja explicito o se
// infiere del serial sintetico / ausencia de maquina, sin inventar captura.
test("Z offline de POS80 y libro se encola con su origen y sin lectura de maquina (S15)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-z-otros");
  saveLease(driver, leaseAbierto());

  const pos80 = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        z_number: 7,
        fiscal_serial: "farm-1-2026-11-14-7",
        fiscal_date: "2026-11-14",
        sesion_caja_id: "ses-1",
        origen: "pos80",
      },
    }),
  );
  assert.equal(pos80.status, 201);

  // El fallback online manda el serial sintetico sin `origen`: se infiere POS80.
  const fallback = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        z_number: 8,
        fiscal_serial: "farm-1-2026-11-14-8",
        fiscal_date: "2026-11-14",
      },
    }),
  );
  assert.equal(fallback.status, 201);

  const libro = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        fiscal_serial: "SER-L",
        fiscal_date: "2026-11-14",
        sesion_caja_id: "ses-1",
        origen: "libro",
      },
    }),
  );
  assert.equal(libro.status, 201);

  const filas = filasOutbox(driver).filter((fila) => fila.kind === "z.report");
  assert.equal(filas.length, 3);
  const payloads = filas.map((fila) => JSON.parse(openField(driver, fila.payloadJson)));

  assert.equal(payloads[0].capturaMaquina, null);
  assert.deepEqual(payloads[0].registro, {
    z_number: 7,
    fiscal_date: "2026-11-14",
    fiscal_serial: "farm-1-2026-11-14-7",
    sesion_caja_id: "ses-1",
    origen: "pos80",
  });
  assert.equal("maquina" in payloads[0].registro, false);

  assert.equal(payloads[1].registro.origen, "pos80");
  assert.equal(payloads[1].registro.fiscal_serial, "farm-1-2026-11-14-8");

  assert.deepEqual(payloads[2].registro, {
    fiscal_date: "2026-11-14",
    sesion_caja_id: "ses-1",
    origen: "libro",
  });
  assert.equal(payloads[2].capturaMaquina, null);
  assert.equal(readTraySnapshot(driver).counts.zPending, 3);
});

// C9: un Z de maquina fiscal sin lectura no se encola vacio: el backend persiste
// esa lectura tal cual y perderla es perder el respaldo del cierre.
test("Z offline de maquina fiscal sin lectura se rechaza sin tocar la cola (C9)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-z-sin-lectura");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: {
        z_number: 9,
        fiscal_date: "2026-11-14",
        sesion_caja_id: "ses-1",
        origen: "maquina_fiscal",
      },
    }),
  );

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /lectura/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

/* ------------------------------------------------------------------ */
/* Lecturas                                                            */
/* ------------------------------------------------------------------ */

// A3/S6/S21: sin red la sesion sale del lease firmado al abrir turno (§9) y
// lleva la forma que el POS sabe parsear (`id`, `caja_id`, `estado_apertura`),
// ademas de los campos del lease. Con solo camelCase el POS resolvia `null` y
// no dejaba vender tras reabrir la app.
test("session devuelve el lease del turno con la forma que consume el POS (A3, B9, §9)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sesion");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }));

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.offline, true);

  const sesion = res.body.data.sesion;
  // Campos del lease firmado.
  assert.equal(sesion.sesionCajaId, "ses-1");
  assert.equal(sesion.cajaId, "caja-1");
  assert.equal(sesion.agentId, "agente-1");
  assert.equal(sesion.status, "open");

  // Nombres que lee `fetchActiveSession`/`parseSession` del POS.
  assert.equal(sesion.id, "ses-1");
  assert.equal(sesion.caja_id, "caja-1");
  assert.equal(sesion.pharmacy_id, "farm-1");
  assert.equal(sesion.usuario_apertura_id, "agente-1");
  assert.equal(sesion.fecha_apertura, "2026-01-01T09:00:00.000Z");
  assert.equal(sesion.estado, "abierta");
  assert.equal(sesion.estado_apertura, "aprobada");
});

// A1: nunca hubo login. No hay lease que devolver y el POS tiene que bloquear,
// no operar con una sesion inventada.
test("session sin lease no inventa un turno (A1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sesion-vacia");

  const res = await handleOfflineRequest(pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }));

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "NO_SESSION");
});

// §6.1/S22: el catalogo sale del cache con stock EFECTIVO (servidor menos ventas
// locales pendientes) y con la forma exacta que consume `getCursorInventory` del
// POS (`medications`, `next_cursor`, `has_more`), no la forma vieja `products`.
test("catalog lee del cache con stock efectivo y la forma que consume el POS (§6.1, S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-catalogo");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10, true)]);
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
  assert.equal(porCodigo.body.products, undefined, "no devuelve la forma vieja");
  assert.equal(porCodigo.body.medications.length, 1);
  assert.equal(porCodigo.body.has_more, false);
  assert.equal(porCodigo.body.next_cursor, null);
  // 3: cuando el reenvio falla y el catalogo sale del cache local, la respuesta
  // lo marca: datos locales no pueden pasar por datos frescos del backend.
  assert.equal(porCodigo.body.offline, true, "el catalogo local se marca offline");

  const med = porCodigo.body.medications[0];
  assert.equal(med.productId, "prod-1");
  assert.equal(med.barCode, "7590001");
  assert.equal(med.name, "Producto prod-1");
  assert.equal(med.price, 6.17, "el POS trabaja en unidades mayores");
  assert.equal(med.lote, "L1");
  assert.equal(med.stock, 8, "10 del server menos las 2 que se vendieron local");
  assert.equal(med.quantity, 8);
  assert.equal(med.controlled, true, "la marca de controlado sale del cache local");

  const porProducto = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor",
      method: "GET",
      params: { product_id: "prod-1" },
    }),
  );
  assert.equal(porProducto.status, 200);
  assert.equal(porProducto.body.medications[0].stock, 8);
});

// S22/D8: el POS manda query/limit/stock_filter/cursor en el query string de la
// URL (no en `params`). El handler local tiene que leerlos de ahi y paginar con
// la misma forma que el backend online.
test("catalog acepta los params reales del POS: query, filtros y paginacion (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-catalogo-params");
  upsertProducts(driver, [
    {
      productId: "prod-1",
      pharmacyId: "farm-1",
      lote: "L1",
      barCode: "7590001",
      name: "Amoxicilina 500 mg",
      price: 617,
      basePrice: 500,
      stockServer: 10,
      syncedAt: "2026-01-01T09:00:00.000Z",
      ttlAt: "2026-01-01T09:05:00.000Z",
    },
    {
      productId: "prod-2",
      pharmacyId: "farm-1",
      lote: "L2",
      barCode: "7590002",
      name: "Ibuprofeno 400 mg",
      price: 300,
      basePrice: 200,
      stockServer: 0,
      syncedAt: "2026-01-01T09:00:00.000Z",
      ttlAt: "2026-01-01T09:05:00.000Z",
    },
  ]);

  const porNombre = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=10&query=amoxi&stock_filter=in",
      method: "GET",
    }),
  );
  assert.equal(porNombre.status, 200);
  assert.deepEqual(
    porNombre.body.medications.map((m) => [m.productId, m.name, m.price, m.stock, m.lote]),
    [["prod-1", "Amoxicilina 500 mg", 6.17, 10, "L1"]],
  );

  const porCodigo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=10&query=7590002",
      method: "GET",
    }),
  );
  assert.deepEqual(
    porCodigo.body.medications.map((m) => m.productId),
    ["prod-2"],
  );

  const sinStock = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=10&stock_filter=out",
      method: "GET",
    }),
  );
  assert.deepEqual(
    sinStock.body.medications.map((m) => m.productId),
    ["prod-2"],
  );

  const primera = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=1&query=mg",
      method: "GET",
    }),
  );
  assert.equal(primera.body.medications.length, 1);
  assert.equal(primera.body.has_more, true);
  assert.equal(typeof primera.body.next_cursor, "string");

  const segunda = await handleOfflineRequest(
    pedido(driver, {
      path: `/admin/Pharmacy/farm-1/medications/cursor?limit=1&query=mg&cursor=${encodeURIComponent(primera.body.next_cursor)}`,
      method: "GET",
    }),
  );
  assert.equal(segunda.body.medications.length, 1);
  assert.notEqual(segunda.body.medications[0].productId, primera.body.medications[0].productId);
  assert.equal(segunda.body.has_more, false);
  assert.equal(segunda.body.next_cursor, null);

  const conResumen = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=1&resumen=true",
      method: "GET",
    }),
  );
  assert.equal(conResumen.body.total, 2);
  assert.equal(typeof conResumen.body.resumen.articulos_bajo_stock, "number");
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
  assert.match(sinTasa.body.message, /tasa congelada/i);
});

// D7/S23: un controlado con stock efectivo 0 se bloquea antes de cobrar, sin
// tocar la base, y ni la confirmación de stock 0 lo habilita.
test("un controlado con stock efectivo 0 se bloquea antes de cobrar y no guarda nada (D7, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-controlado-cero");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-ctl", "7590100", "L1", 0, true)]);
  const antes = estadoBase(driver);

  for (const extra of [{}, { confirmStockZero: true }]) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta({
          ...extra,
          medications: [
            {
              productId: "prod-ctl",
              barCode: "7590100",
              name: "Controlado",
              price: 6.17,
              quantity: 1,
              lote: "L1",
            },
          ],
        }),
      }),
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.success, false);
    assert.equal(res.body.offline, true);
    assert.equal(res.body.code, "CONTROLLED_WITHOUT_STOCK");
    assert.match(res.body.message, /controlado/i);
    assert.deepEqual(estadoBase(driver), antes);
    assert.equal(driver.get("SELECT count(*) AS total FROM pin_attempt").total, 0);
  }
});

// E1/E7/S23: stock efectivo 0 no controlado exige confirmación explícita. Sin
// ella no se guarda nada; con ella se guarda y el lote queda pendiente de conteo.
test("stock efectivo 0 exige confirmación y con ella se guarda con conteo pendiente (E1, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-stock-cero");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-zero", "7590101", "L1", 0)]);
  const antes = estadoBase(driver);

  const sinConfirmar = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        medications: [
          { barCode: "7590101", name: "Sin stock", price: 6.17, quantity: 2, lote: "L1" },
        ],
      }),
    }),
  );

  assert.equal(sinConfirmar.status, 409);
  assert.equal(sinConfirmar.body.success, false);
  assert.equal(sinConfirmar.body.offline, true);
  assert.equal(sinConfirmar.body.code, "STOCK_ZERO_CONFIRMATION_REQUIRED");
  assert.equal(sinConfirmar.body.reason, "needs_zero_confirmation");
  assert.equal(sinConfirmar.body.requiresConfirmation, true);
  assert.match(sinConfirmar.body.message, /stock/i);
  assert.deepEqual(estadoBase(driver), antes);

  const confirmada = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        confirmStockZero: true,
        medications: [
          { barCode: "7590101", name: "Sin stock", price: 6.17, quantity: 2, lote: "L1" },
        ],
      }),
    }),
  );

  assert.equal(confirmada.status, 201);
  assert.equal(confirmada.body.orderId, "ORD-0001");
  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.status, "pending");
  assert.equal(driver.get("SELECT count(*) AS total FROM stock_movement_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 1);
  // El negativo se audita y el lote sigue pendiente de conteo físico.
  const efectivo = driver.get(
    `SELECT stock_server + COALESCE((SELECT sum(delta) FROM stock_movement_local
       WHERE product_id = pc.product_id AND lote = pc.lote AND synced_at IS NULL), 0) AS stock
       FROM product_cache pc WHERE product_id = 'prod-zero' AND lote = 'L1'`,
  );
  assert.equal(efectivo.stock, -2);
  const contado = driver.get(
    "SELECT counted_at AS countedAt FROM product_cache WHERE product_id = 'prod-zero' AND lote = 'L1'",
  );
  assert.equal(contado.countedAt, null);
});

// R12/S23: el tope anti abuso bloquea la cuarta venta negativa del turno con la
// guía de PIN del agente (su propia contraseña). Un booleano suelto no lo
// levanta; un PIN real sí.
test("el tope de negativos bloquea, un booleano no lo levanta y un PIN real sí (R12, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tope-negativos");
  configurarPin(driver);
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [
    producto("prod-ok", "7590200", "L1", 100),
    producto("prod-neg", "7590201", "L1", 0),
  ]);
  await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        id: "ORD-PRE-VENTA",
        medications: [
          { productId: "prod-ok", barCode: "7590200", name: "Normal", price: 6.17, quantity: 1, lote: "L1" },
        ],
      }),
    }),
  );
  // 20 ventas normales dejan la proporción del turno por debajo del 15 %.
  for (let i = 1; i <= 20; i += 1) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta({
          id: `ORD-OK-${i}`,
          medications: [
            { productId: "prod-ok", barCode: "7590200", name: "Normal", price: 6.17, quantity: 1, lote: "L1" },
          ],
        }),
      }),
    );
    assert.equal(res.status, 201);
  }

  for (let i = 1; i <= 3; i += 1) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta({
          id: `ORD-NEG-${i}`,
          confirmStockZero: true,
          medications: [
            { productId: "prod-neg", barCode: "7590201", name: "Negativo", price: 6.17, quantity: 1, lote: "L1" },
          ],
        }),
      }),
    );
    assert.equal(res.status, 201, `la venta negativa ${i} debe guardarse`);
  }

  const antes = estadoBase(driver);
  const cuarta = modeloOrden({
    id: "ORD-NEG-4",
    confirmStockZero: true,
    medications: [
      { productId: "prod-neg", barCode: "7590201", name: "Negativo", price: 6.17, quantity: 1, lote: "L1" },
    ],
  });

  // Sin PIN: bloqueada con la guía explícita y sin guardar.
  const sinPin = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [cuarta],
    }),
  );
  assert.equal(sinPin.status, 409);
  assert.equal(sinPin.body.code, "NEGATIVE_STOCK_LIMIT");
  assert.equal(sinPin.body.requiresSupervisorPin, true);
  assert.equal(
    sinPin.body.message,
    "Se alcanzó el tope de ventas con stock negativo del turno: necesita el PIN del agente para continuar.",
  );
  assert.deepEqual(estadoBase(driver), antes);

  // Un booleano o una forma falsa no levantan el tope.
  for (const extra of [{ supervisorApproved: true }, { supervisor: { approved: true } }]) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: [modeloOrden({ ...cuarta, ...extra })],
      }),
    );
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "NEGATIVE_STOCK_LIMIT");
    assert.deepEqual(estadoBase(driver), antes);
  }

  // PIN incorrecto: no guarda y audita el intento.
  const pinMalo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [modeloOrden({ ...cuarta, supervisorPin: "0000" })],
    }),
  );
  assert.equal(pinMalo.status, 403);
  assert.equal(pinMalo.body.code, "PIN_INVALID");
  assert.deepEqual(estadoBase(driver), antes);

  // PIN correcto del agente: levanta el tope para esta venta.
  const conPin = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: [modeloOrden({ ...cuarta, supervisorPin: PIN })],
    }),
  );
  assert.equal(conPin.status, 201);
  assert.equal(conPin.body.orderId, "ORD-NEG-4");
  assert.equal(getLocalOrder(driver, "ORD-NEG-4").status, "pending");
});

// D4/S23: una venta a crédito no se puede verificar sin red. Se rechaza con
// motivo explícito y no se guarda nada.
test("la venta a crédito se rechaza sin internet y no guarda nada (D4, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-credito");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  const antes = estadoBase(driver);

  for (const method of ["credit", "credito", "crédito", "CRÉDITO"]) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta({ payments: [{ method, amount: 12.34, currency: "USD" }] }),
      }),
    );

    assert.equal(res.status, 409, method);
    assert.equal(res.body.success, false);
    assert.equal(res.body.offline, true);
    assert.equal(res.body.code, "CREDIT_NEEDS_INTERNET");
    assert.match(res.body.message, /crédito/i);
    assert.match(res.body.message, /internet|verificar/i);
    assert.deepEqual(estadoBase(driver), antes);
  }
});

// D1/D2/S23: con tasa congelada en meta la venta usa esa tasa como base, no la
// que manda el POS (que pudo cambiar a mitad del turno).
test("la venta usa la tasa congelada del turno sobre la que manda el POS (D1, D2, S23)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tasa-congelada-venta");
  setMeta(driver, "rate", "50.5");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({ rate: 36.5 }),
    }),
  );

  assert.equal(res.status, 201);
  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.rate, "50.5");

  // S23/D2: lo que viaja al backend lleva la MISMA tasa congelada y el mismo
  // cuerpo normalizado que quedo en order_local.payload_json, no el request crudo.
  const filaOutbox = driver.get(
    "SELECT payload_json AS payloadJson FROM outbox WHERE entity_id = 'ORD-0001' AND kind = 'order.created'",
  );
  const payloadOutbox = JSON.parse(openField(driver, filaOutbox.payloadJson));
  assert.equal(payloadOutbox.order.rate, 50.5, "el outbox lleva la tasa congelada, no la del POS");
  const payloadLocal = JSON.parse(
    openField(driver, driver.get("SELECT payload_json AS payloadJson FROM order_local WHERE id = 'ORD-0001'").payloadJson),
  );
  assert.deepEqual(payloadOutbox.order, payloadLocal, "el body de la cola es el mismo que el local");
  assert.equal(payloadOutbox.order.totalreal, 12.34);
  assert.equal(payloadOutbox.order.totalsystem, 12.34);

  const caja = driver.get(
    "SELECT monto_ves AS montoVes, tasa FROM cash_movement_local WHERE tipo = 'venta'",
  );
  assert.equal(caja.tasa, "50.5");
  assert.equal(caja.montoVes, Math.round(12.34 * 50.5 * 100));
});

// Sin tasa congelada la tasa que manda el POS sigue viajando tal cual al
// backend (PRESERVE de D1/D2).
test("sin tasa congelada, la tasa del request viaja en el payload de la cola (D1, D2)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tasa-request-venta");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({ rate: 36.5 }),
    }),
  );

  assert.equal(res.status, 201);
  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.rate, "36.5");
  const filaOutbox = driver.get(
    "SELECT payload_json AS payloadJson FROM outbox WHERE entity_id = 'ORD-0001' AND kind = 'order.created'",
  );
  const payloadOutbox = JSON.parse(openField(driver, filaOutbox.payloadJson));
  assert.equal(payloadOutbox.order.rate, 36.5);
  assert.equal(payloadOutbox.order.totalreal, 12.34);
  assert.equal(payloadOutbox.order.totalsystem, 12.34);
  assert.deepEqual(payloadOutbox.order, orden.payload);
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

/* ------------------------------------------------------------------ */
/* Salidas legales de la bandeja (S16, S17)                            */
/* ------------------------------------------------------------------ */

import { claim, markConflict, markFailed } from "../lib/outbox/engine.ts";
import { setOrderStatus } from "../lib/repos/orders.ts";
import {
  TRAY_COMPLETE_PATH,
  TRAY_REFUND_PATH,
  TRAY_SUBSTITUTE_PATH,
} from "../lib/gate.ts";

function forwarderFalso(handler) {
  const calls = [];
  return {
    calls,
    async forward(req) {
      calls.push(req);
      return await handler(req, calls.length);
    },
  };
}

function ok(body = {}, status = 200) {
  return { ok: true, status, body };
}

/** Forwarder de la anulacion: responde la factura y su detalle, y delega el POST. */
function forwarderAnulacion(alPost) {
  return forwarderFalso((req) => {
    if (req.url === "/admin/facturas") {
      return ok({
        data: [
          { id: "FAC-1", numero_control: "001-001", sesion_caja_id: "ses-1", total_ves: 123.4, tasa_cambio: 36.5 },
        ],
      });
    }

    if (req.url === "/admin/facturas/FAC-1") {
      return ok({
        data: {
          factura: { id: "FAC-1", numero_control: "001-001", sesion_caja_id: "ses-1", total_ves: 123.4, tasa_cambio: 36.5 },
          detalles: [{ id: "DET-1", descripcion: "Amoxicilina 500 mg", cantidad: 2, precio_unitario_ves: 52.29 }],
          transacciones: [{ metodo_pago: "Efectivo", moneda: "VES", monto_ves: 123.4 }],
        },
      });
    }

    return alPost(req);
  });
}

function sinRed() {
  return { ok: false, reason: "network", message: "sin red" };
}

async function ventaEnConflicto(driver, overrides = {}) {
  configurarPin(driver);
  // H4: la venta tiene que ser del turno abierto en esta terminal.
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [
    producto("prod-1", "7590001", "L1", 10),
    producto("prod-2", "7590002", "L2", 5),
  ]);
  driver.run(
    "UPDATE product_cache SET price = 900, name = 'Ibuprofeno 400 mg' WHERE product_id = 'prod-2'",
  );

  const alta = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: cuerpoVenta(overrides),
      params: { sesion_caja_id: "ses-1" },
    }),
  );
  assert.equal(alta.status, 201);

  const fila = driver.get("SELECT seq FROM outbox WHERE entity_id = 'ORD-0001'");
  claim(driver, fila.seq, NOW);
  markFailed(driver, fila.seq, "timeout", NOW);
  claim(driver, fila.seq, "2026-01-01T10:06:00.000Z");
  markConflict(driver, fila.seq, "producto desactivado en el servidor");
  setOrderStatus(driver, "ORD-0001", "conflict", {
    lastError: "producto desactivado en el servidor",
  });
  driver.run("UPDATE outbox SET attempts = 1 WHERE seq = ?", [fila.seq]);

  return fila.seq;
}

test("las salidas de la bandeja sin forwarder responden 503 NEEDS_INTERNET (S16, S17, §8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-sin-red");
  const seq = await ventaEnConflicto(driver);

  for (const [path, body] of [
    [TRAY_COMPLETE_PATH, { orderId: "ORD-0001", pin: PIN }],
    [
      TRAY_SUBSTITUTE_PATH,
      {
        orderId: "ORD-0001",
        pin: PIN,
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
    ],
    [TRAY_REFUND_PATH, { orderId: "ORD-0001", pin: PIN }],
  ]) {
    const res = await handleOfflineRequest(pedido(driver, { path, body }));

    assert.equal(res.status, 503, path);
    assert.deepEqual(res.body, {
      success: false,
      offline: true,
      code: "NEEDS_INTERNET",
      message: "Esta operación necesita internet",
    });
  }

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "conflict");
  const fila = driver.get("SELECT state, attempts FROM outbox WHERE seq = ?", [seq]);
  assert.equal(fila.state, "conflict");
  assert.equal(fila.attempts, 1);
});

test("la ruta local de Completar rearma la venta y su outbox (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-completar");
  const seq = await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.orderId, "ORD-0001");
  assert.equal(res.body.data.status, "pending");

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");
  const fila = driver.get(
    "SELECT state, attempts, next_attempt_at AS nextAttemptAt FROM outbox WHERE seq = ?",
    [seq],
  );
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
  assert.equal(fila.nextAttemptAt, null);
});

test("la ruta local de Sustituir cambia la linea y rearma la venta (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-sustituir");
  const seq = await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: PIN,
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 3 },
      },
      forwarder,
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);

  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.status, "pending");
  assert.equal(orden.total, 2700);
  assert.deepEqual(
    orden.items.map((linea) => [linea.productId, linea.lote, linea.qty, linea.price]),
    [["prod-2", "L2", 3, 900]],
  );

  const fila = driver.get("SELECT state, attempts FROM outbox WHERE seq = ?", [seq]);
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
});

test("Sustituir rechaza una venta con comprobante fiscal con motivo explicito (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-sustituir-fiscal");
  const seq = await ventaEnConflicto(driver, {
    numeroControlInterno: "001-001",
    serieFiscal: "SER-1",
  });
  const forwarder = forwarderFalso(() => ok({}));

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: PIN,
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /comprobante fiscal/i);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "conflict");
  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [seq]).state, "conflict");
});

test("Anular con devolución sin comprobante fiscal se rechaza con motivo explicito (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-sin-fiscal");
  await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 409);
  assert.match(res.body.message, /comprobante fiscal/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 0);
  assert.equal(forwarder.calls.length, 0);
});

test("Anular con devolución emite la nota de crédito y encola la devolución como solicitud (D5, D6)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular");
  await ventaEnConflicto(driver, {
    numeroControlInterno: "001-001",
    serieFiscal: "SER-1",
  });

  const antesCaja = driver.get("SELECT count(*) AS total FROM cash_movement_local").total;
  const antesStock = driver
    .all("SELECT id, product_id AS productId, delta FROM stock_movement_local ORDER BY id")
    .map((fila) => ({ ...fila }));
  const forwarder = forwarderFalso((req) => {
    if (req.method === "GET" && req.url === "/admin/facturas") {
      return ok({
        success: true,
        data: [
          {
            id: "FAC-1",
            numero_control: "001-001",
            sesion_caja_id: "ses-1",
            total_ves: 123.4,
            tasa_cambio: 36.5,
          },
        ],
      });
    }

    if (req.method === "GET" && req.url === "/admin/facturas/FAC-1") {
      return ok({
        success: true,
        data: {
          factura: {
            id: "FAC-1",
            numero_control: "001-001",
            sesion_caja_id: "ses-1",
            total_ves: 123.4,
            tasa_cambio: 36.5,
          },
          detalles: [
            {
              id: "DET-1",
              descripcion: "Amoxicilina 500 mg",
              cantidad: 2,
              precio_unitario_ves: 52.29,
              iva_porcentaje: 16,
            },
          ],
          transacciones: [
            { metodo_pago: "Efectivo", moneda: "VES", monto_ves: 123.4 },
          ],
        },
      });
    }

    if (req.method === "POST" && req.url === "/admin/notas-credito") {
      return ok({ success: true, data: { id: "NC-1" } }, 201);
    }

    throw new Error(`llamada inesperada: ${req.method} ${req.url}`);
  });

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
      headers: { Authorization: "Bearer token-1" },
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.orderId, "ORD-0001");
  assert.equal(res.body.data.facturaId, "FAC-1");

  // El backend recibe la nota de crédito con el DTO exacto.
  assert.equal(forwarder.calls.length, 3);
  assert.equal(forwarder.calls[0].method, "GET");
  assert.equal(forwarder.calls[0].url, "/admin/facturas");
  assert.deepEqual(forwarder.calls[0].params, {
    numero_control: "001-001",
    pharmacy_id: "farm-1",
  });
  assert.equal(forwarder.calls[1].method, "GET");
  assert.equal(forwarder.calls[1].url, "/admin/facturas/FAC-1");

  const nc = forwarder.calls[2];
  assert.equal(nc.method, "POST");
  assert.equal(nc.url, "/admin/notas-credito");
  assert.equal(nc.headers.Authorization, "Bearer token-1");
  assert.deepEqual(nc.data, {
    factura_id: "FAC-1",
    sesion_caja_id: "ses-1",
    numero_control: "NC-ORD-0001",
    motivo: "devolucion",
    tasa_cambio: 36.5,
    observaciones: "Anulación de venta offline ORD-0001",
    detalles: [
      {
        detalle_factura_id: "DET-1",
        descripcion: "Amoxicilina 500 mg",
        cantidad: 2,
        precio_unitario_ves: 52.29,
        iva_porcentaje: 16,
      },
    ],
    movimientos_caja: [
      {
        moneda: "VES",
        monto_original: 123.4,
        tasa_cambio: 36.5,
        metodo_pago: "Efectivo",
      },
    ],
  });

  // La devolución queda encolada como solicitud, no aplicada en local.
  const filas = filasOutbox(driver).filter((fila) => fila.kind === "transaccion");
  assert.equal(filas.length, 1);
  assert.equal(filas[0].entityId, "devolucion:ORD-0001");
  assert.equal(filas[0].idempotencyKey, "devolucion:ORD-0001");
  assert.equal(filas[0].state, "pending");
  assert.deepEqual(JSON.parse(openField(driver, filas[0].payloadJson)), {
    id: "devolucion:ORD-0001",
    client_op_id: "devolucion:ORD-0001",
    caja_id: "caja-1",
    sesion_caja_id: "ses-1",
    tipo: "Devolucion",
    moneda: "VES",
    monto_original: 123.4,
    tasa_cambio: 36.5,
    metodo_pago: "Efectivo",
    descripcion: "Anulación de venta offline ORD-0001",
  });

  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, antesCaja);
  assert.deepEqual(
    driver
      .all("SELECT id, product_id AS productId, delta FROM stock_movement_local ORDER BY id")
      .map((fila) => ({ ...fila })),
    antesStock,
  );
  // T27/S24: la venta existe en el backend y fue acreditada. La orden pasa a su
  // estado terminal `refunded` y la fila order.created deja de contar pendiente.
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "refunded");
  assert.equal(
    driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-0001' AND kind = 'order.created'").state,
    "done",
  );

  // Un segundo clic no emite otra nota de crédito ni duplica la solicitud.
  const repetida = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
      headers: { Authorization: "Bearer token-1" },
    }),
  );
  assert.equal(repetida.status, 200);
  assert.equal(repetida.body.data.alreadyRequested, true);
  assert.equal(forwarder.calls.length, 3);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 1);
});

test("Anular con devolución sin red responde 503 NEEDS_INTERNET y no encola nada (D5, §8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-sin-red");
  await ventaEnConflicto(driver, {
    numeroControlInterno: "001-001",
    serieFiscal: "SER-1",
  });
  const forwarder = forwarderFalso(() => sinRed());

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {
    success: false,
    offline: true,
    code: "NEEDS_INTERNET",
    message: "Esta operación necesita internet",
  });
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 0);
});

test("Anular con devolución avisa cuando la factura no existe en el servidor (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-sin-factura");
  await ventaEnConflicto(driver, {
    numeroControlInterno: "001-001",
    serieFiscal: "SER-1",
  });
  const forwarder = forwarderFalso(() => ok({ success: true, data: [] }));

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 409);
  assert.match(res.body.message, /no se encontró la factura/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 0);
});

test("Anular con devolución propaga el rechazo de la nota de crédito sin encolar (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-rechazo");
  await ventaEnConflicto(driver, {
    numeroControlInterno: "001-001",
    serieFiscal: "SER-1",
  });
  const forwarder = forwarderFalso((req) => {
    if (req.url === "/admin/facturas") {
      return ok({
        success: true,
        data: [{ id: "FAC-1", numero_control: "001-001", sesion_caja_id: "ses-1", total_ves: 100, tasa_cambio: 36.5 }],
      });
    }
    if (req.url === "/admin/facturas/FAC-1") {
      return ok({
        success: true,
        data: {
          factura: { id: "FAC-1", total_ves: 100, tasa_cambio: 36.5 },
          detalles: [{ id: "D1", descripcion: "x", cantidad: 1, precio_unitario_ves: 100 }],
          transacciones: [{ metodo_pago: "Efectivo", moneda: "VES", monto_ves: 100 }],
        },
      });
    }
    return ok({ success: false, message: "La factura ya tiene una nota de crédito vigente" }, 400);
  });

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /nota de crédito/i);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 0);
});

/* ------------------------------------------------------------------ */
/* PIN offline en las salidas sensibles (S18, D3, H5)                  */
/* ------------------------------------------------------------------ */

test("las salidas de la bandeja sin PIN responden PIN_REQUIRED y no tocan la base (S18)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-requerido");
  await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));
  const antes = estadoBase(driver);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001" },
      forwarder,
    }),
  );

  assert.equal(res.status, 401);
  assert.equal(res.body.success, false);
  assert.equal(res.body.offline, true);
  assert.equal(res.body.code, "PIN_REQUIRED");
  assert.match(res.body.message, /PIN/);
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);
});

test("PIN incorrecto responde los intentos restantes y a los 3 fallos bloquea (S18, H5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-intentos");
  await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));
  const antes = estadoBase(driver);

  const primero = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: "0000",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );
  assert.equal(primero.status, 403);
  assert.equal(primero.body.code, "PIN_INVALID");
  assert.equal(primero.body.attemptsLeft, 2);
  assert.match(primero.body.message, /2/);
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);

  const segundo = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: "0000",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );
  assert.equal(segundo.status, 403);
  assert.equal(segundo.body.code, "PIN_INVALID");
  assert.equal(segundo.body.attemptsLeft, 1);
  assert.deepEqual(estadoBase(driver), antes);

  const tercero = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: "0000",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );
  assert.equal(tercero.status, 423);
  assert.equal(tercero.body.code, "PIN_LOCKED");
  assert.equal(tercero.body.remainingMinutes, 5);
  assert.match(tercero.body.message, /5/);
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);

  // Bloqueado: ni siquiera el PIN correcto aplica la salida.
  const bloqueado = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: PIN,
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );
  assert.equal(bloqueado.status, 423);
  assert.equal(bloqueado.body.code, "PIN_LOCKED");
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);

  const auditoria = driver
    .all("SELECT agent_id AS agentId, result, failed_streak AS streak, locked_until AS lockedUntil FROM pin_attempt ORDER BY id")
    .map((fila) => ({ ...fila }));
  assert.equal(auditoria.length, 4);
  assert.deepEqual(
    auditoria.map((fila) => [fila.agentId, fila.result, fila.streak]),
    [
      ["agente-1", "invalid", 1],
      ["agente-1", "invalid", 2],
      ["agente-1", "locked", 3],
      ["agente-1", "locked", 3],
    ],
  );
  assert.equal(auditoria[2].lockedUntil, "2026-01-01T10:05:00.000Z");
});

test("el PIN correcto aplica la salida y reinicia la racha (S18)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-correcto");
  await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({}));

  const fallo = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: "0000" },
      forwarder,
    }),
  );
  assert.equal(fallo.status, 403);
  assert.equal(fallo.body.code, "PIN_INVALID");

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");

  const ultimo = driver.get(
    "SELECT result, failed_streak AS streak, locked_until AS lockedUntil FROM pin_attempt ORDER BY id DESC LIMIT 1",
  );
  assert.deepEqual({ ...ultimo }, { result: "ok", streak: 0, lockedUntil: null });
});

test("sin verificador configurado la salida queda bloqueada con mensaje explícito (S18)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-sin-verificador");
  await ventaEnConflicto(driver);
  driver.run("UPDATE agent_cache SET pin_hash = NULL WHERE id = ?", [AGENT.id]);
  const forwarder = forwarderFalso(() => ok({}));
  const antes = estadoBase(driver);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, "PIN_NOT_CONFIGURED");
  assert.match(res.body.message, /no tiene un PIN válido configurado/i);
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);
});

test("un verificador corrupto tampoco autentica ni aplica la salida (S18)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-corrupto");
  await ventaEnConflicto(driver);
  driver.run("UPDATE agent_cache SET pin_hash = 'pbkdf2-sha256$210000$roto$roto' WHERE id = ?", [AGENT.id]);
  const forwarder = forwarderFalso(() => ok({}));
  const antes = estadoBase(driver);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );

  assert.equal(res.status, 403);
  assert.equal(res.body.code, "PIN_NOT_CONFIGURED");
  assert.deepEqual(estadoBase(driver), antes);
  assert.equal(forwarder.calls.length, 0);
});

test("las salidas de la bandeja rechazan con 403 sin permiso o con una orden de otro turno (H4)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-403");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  const antes = driver.all("SELECT * FROM outbox ORDER BY seq").map((fila) => ({ ...fila }));
  const forwarder = forwarderFalso(() => ok({}));

  const sinPermiso = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
      permits: [],
    }),
  );
  assert.equal(sinPermiso.status, 403);
  assert.equal(sinPermiso.body.success, false);
  assert.match(sinPermiso.body.message, /supervisor/i);

  driver.run("UPDATE order_local SET sesion_caja_id = 'ses-2' WHERE id = 'ORD-0001'");
  const otroTurno = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
    }),
  );
  assert.equal(otroTurno.status, 403);
  assert.equal(otroTurno.body.message, sinPermiso.body.message, "no filtra si la orden existe");

  assert.equal(forwarder.calls.length, 0);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "conflict");
  assert.deepEqual(driver.all("SELECT * FROM outbox ORDER BY seq").map((fila) => ({ ...fila })), antes);
});

test("Anular con devolución reserva el marcador antes del POST y las llamadas simultáneas emiten una sola nota (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-reserva");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  const numeros = [];
  let reservaEnPost = null;
  const forwarder = forwarderAnulacion((req) => {
    reservaEnPost = driver.get(
      "SELECT state FROM outbox WHERE idempotency_key = 'devolucion:ORD-0001'",
    );
    numeros.push(req.data.numero_control);
    return ok({ success: true, data: { id: "NC-1" } }, 201);
  });

  const [a, b] = await Promise.all([
    handleOfflineRequest(
      pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
    ),
    handleOfflineRequest(
      pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
    ),
  ]);

  assert.equal(reservaEnPost?.state, "blocked", "la reserva ya está escrita, bloqueada, cuando se llama al backend");
  assert.equal(numeros.length, 1, "una sola nota de crédito");
  assert.equal(numeros[0], "NC-ORD-0001");
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(
    driver.get("SELECT state FROM outbox WHERE idempotency_key = 'devolucion:ORD-0001'").state,
    "pending",
    "la reserva pasa a pendiente solo cuando el backend aceptó la nota",
  );
});

test("una nota de crédito fallida libera la reserva y el reintento reutiliza el mismo numero_control (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-reintento");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  const numeros = [];
  const falla = forwarderAnulacion((req) => {
    numeros.push(req.data.numero_control);
    return sinRed();
  });

  const primero = await handleOfflineRequest(
    pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder: falla }),
  );
  assert.equal(primero.status, 503);
  assert.equal(
    driver.get("SELECT count(*) AS total FROM outbox WHERE idempotency_key = 'devolucion:ORD-0001'").total,
    0,
    "la reserva se libera",
  );

  const reintento = forwarderAnulacion((req) => {
    numeros.push(req.data.numero_control);
    return ok({ success: true, data: { id: "NC-1" } }, 201);
  });
  const segundo = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_REFUND_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder: reintento,
      now: "2026-01-01T11:30:00.000Z",
    }),
  );

  assert.equal(segundo.status, 200);
  assert.equal(segundo.body.data.alreadyRequested, false);
  assert.equal(numeros.length, 2);
  assert.equal(numeros[0], numeros[1], "mismo numero_control aunque cambie la hora");
  assert.equal(numeros[1], "NC-ORD-0001");

  const tercero = await handleOfflineRequest(
    pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder: reintento }),
  );
  assert.equal(tercero.status, 200);
  assert.equal(tercero.body.data.alreadyRequested, true);
  assert.equal(numeros.length, 2, "tras el éxito no hay otro POST");
  assert.equal(reintento.calls.filter((call) => call.method === "POST").length, 1);
});

test("tras anular con devolución, Completar y Sustituir se rechazan sin tocar la base (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-bloqueo");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  const forwarder = forwarderAnulacion(() => ok({ success: true, data: { id: "NC-1" } }, 201));

  const anulada = await handleOfflineRequest(
    pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
  );
  assert.equal(anulada.status, 200);

  const antes = driver.all("SELECT * FROM outbox ORDER BY seq").map((fila) => ({ ...fila }));
  const completar = await handleOfflineRequest(
    pedido(driver, { path: TRAY_COMPLETE_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
  );
  const sustituir = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_SUBSTITUTE_PATH,
      body: {
        orderId: "ORD-0001",
        pin: PIN,
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
      },
      forwarder,
    }),
  );

  assert.equal(completar.status, 409);
  assert.match(completar.body.message, /nota de crédito/i);
  assert.equal(sustituir.status, 409);
  assert.match(sustituir.body.message, /nota de crédito/i);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "refunded");
  assert.deepEqual(driver.all("SELECT * FROM outbox ORDER BY seq").map((fila) => ({ ...fila })), antes);

  // T27/S24: la venta anulada deja de trabar el cierre como conflicto, el
  // snapshot expone refundRequested y la fila order.created ya no es pendiente.
  const snapshot = readTraySnapshot(driver);
  assert.equal(snapshot.counts.conflicts, 0);
  assert.equal(
    driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-0001' AND kind = 'order.created'").state,
    "done",
  );
  const fila = snapshot.items.find((item) => item.orderId === "ORD-0001");
  assert.ok(fila, "la venta anulada sigue visible mientras la devolucion esta pendiente");
  assert.equal(fila.status, "refunded");
  assert.equal(fila.refundRequested, true);

  // Cuando la devolucion se sube al backend, el turno queda sin pendientes ni
  // conflictos: el cierre deja de estar trabado por esta venta.
  driver.run("UPDATE outbox SET state = 'done' WHERE idempotency_key = 'devolucion:ORD-0001'");
  const final = readTraySnapshot(driver);
  assert.equal(final.counts.pending, 0);
  assert.equal(final.counts.conflicts, 0);
  assert.deepEqual(final.items, []);
});

// 4a: la ruta arma el contexto con los permisos del token de next-auth
// (`permitsFromSession(token.user)`). Con permiso la salida pasa; sin permisos,
// 403: sin este puente la bandeja quedaba en 403 tambien con un supervisor.
test("los permisos de la sesión llegan al contexto: con permiso la salida pasa y sin permisos responde 403 (H4)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-permisos-sesion");
  await ventaEnConflicto(driver);
  const forwarder = forwarderFalso(() => ok({ success: true }, 200));

  const conPermiso = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
      permits: permitsFromSession({ id: "agente-1", permits: ["accounting.cash"] }),
    }),
  );
  assert.equal(conPermiso.status, 200);
  assert.equal(conPermiso.body.success, true);

  const sinPermisos = await handleOfflineRequest(
    pedido(driver, {
      path: TRAY_COMPLETE_PATH,
      body: { orderId: "ORD-0001", pin: PIN },
      forwarder,
      permits: permitsFromSession({ id: "agente-1" }),
    }),
  );
  assert.equal(sinPermisos.status, 403);
  assert.equal(sinPermisos.body.success, false);
  assert.match(sinPermisos.body.message, /supervisor/i);
});

/* ------------------------------------------------------------------ */
/* E6 · Lote vencido detectado con la fecha local                      */
/* ------------------------------------------------------------------ */

/** Fecha local `YYYY-MM-DD` del reloj inyectado (no la UTC). */
function fechaLocalDe(iso) {
  const fecha = new Date(iso);
  const y = fecha.getFullYear();
  const m = String(fecha.getMonth() + 1).padStart(2, "0");
  const d = String(fecha.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Corre `dias` (positivo o negativo) sobre una fecha `YYYY-MM-DD` local. */
function correrDias(dia, dias) {
  const [y, m, d] = dia.split("-").map(Number);
  return fechaLocalDe(new Date(y, m - 1, d + dias).toISOString());
}

// E6: la dispensacion ya ocurrio y ocultarla es peor. La venta se aplica, pero
// con bandera de incidente sanitario: aviso explicito al cajero y marca
// persistida en la orden. Nada se bloquea: ni stock, ni caja, ni outbox.
test("un lote vencido se vende con aviso sanitario y queda marcado en la orden (E6)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-vencido");
  const ayer = correrDias(fechaLocalDe(NOW), -1);
  upsertProducts(driver, [
    { ...producto("prod-1", "7590001", "L1", 10), vencimiento: ayer },
  ]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: cuerpoVenta(),
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(res.status, 201, "la venta NO se bloquea");
  assert.equal(res.body.success, true);
  assert.equal(res.body.orderId, "ORD-0001");
  assert.equal(res.body.sanitaryIncident, true, "la respuesta lleva la bandera sanitaria");
  assert.ok(Array.isArray(res.body.warnings) && res.body.warnings.length === 1);
  const aviso = res.body.warnings[0];
  assert.equal(aviso.code, "EXPIRED_LOT");
  assert.equal(aviso.productId, "prod-1");
  assert.equal(aviso.lote, "L1");
  assert.equal(aviso.vencimiento, ayer);
  assert.match(aviso.message, /vencid/i, "el aviso dice que el lote esta vencido");
  assert.match(String(res.body.message), /sanitari/i, "el mensaje al cajero lo avisa");

  // La marca vive en la base: sobrevive al reinicio y la lee el reporte.
  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.expiredLot, true);
  const fila = driver.get("SELECT expired_lot AS expiredLot FROM order_local WHERE id = ?", [
    "ORD-0001",
  ]);
  assert.equal(fila.expiredLot, 1);

  // Nada se bloqueo: stock descontado y la operacion encolada para sincronizar.
  const stock = driver.get(
    "SELECT delta FROM stock_movement_local WHERE product_id = ? AND lote = ?",
    ["prod-1", "L1"],
  );
  assert.equal(stock.delta, -2);
  assert.equal(filasOutbox(driver).length, 1);

  // D12: el reintento de la misma venta no duplica nada y no pierde el aviso.
  const repetida = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: cuerpoVenta(),
      params: { sesion_caja_id: "ses-1" },
    }),
  );
  assert.equal(repetida.status, 201);
  assert.equal(repetida.body.sanitaryIncident, true, "el reintento vuelve con el mismo aviso");
  assert.equal(
    driver.get("SELECT count(*) AS total FROM order_local").total,
    1,
    "la venta repetida no crea una segunda orden",
  );
});

test("un lote vigente no se marca ni cambia la respuesta de la venta (E6)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-vigente");
  const manana = correrDias(fechaLocalDe(NOW), 1);
  upsertProducts(driver, [
    { ...producto("prod-1", "7590001", "L1", 10), vencimiento: manana },
  ]);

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
    id: "ORD-0001",
    message: "guardada local",
  });
  assert.equal(getLocalOrder(driver, "ORD-0001").expiredLot, false);
});

test("un lote sin fecha de vencimiento nunca se marca (E6)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sin-vencimiento");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: cuerpoVenta(),
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.sanitaryIncident, undefined);
  assert.deepEqual(res.body.warnings, undefined);
  assert.equal(getLocalOrder(driver, "ORD-0001").expiredLot, false);
});

// D1/D2 + ajuste manual: una tasa puesta a mano por el cajero (toggle API/MANUAL)
// manda sobre la congelada. Si no, el ticket cobrado con la tasa manual y la
// orden que se registra quedarian con tasas distintas.
test("la tasa MANUAL del cajero manda sobre la congelada en la venta offline", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tasa-manual");
  setMeta(driver, "rate", "50.5");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({ rate: 42.25, rateManual: true }),
    }),
  );

  assert.equal(res.status, 201);
  const orden = getLocalOrder(driver, "ORD-0001");
  assert.equal(orden.rate, "42.25");

  const filaOutbox = driver.get(
    "SELECT payload_json AS payloadJson FROM outbox WHERE entity_id = 'ORD-0001' AND kind = 'order.created'",
  );
  const payloadOutbox = JSON.parse(openField(driver, filaOutbox.payloadJson));
  assert.equal(payloadOutbox.order.rate, 42.25, "el backend recibe la tasa manual cobrada");
});

// S1/D1: el POS manda los pagos en divisa como method "dollars" /
// "divisaElectronica" sin campo currency. El libro de caja no puede grabarlos
// como bolivares: el arqueo quedaria corto por (tasa - 1) * monto.
test("los pagos dollars y divisaElectronica sin currency se registran en USD (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-divisa");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        id: "ORD-USD-1",
        totalreal: 10,
        totalsystem: 10,
        medications: [{ barCode: "7590001", name: "Amoxicilina", price: 10, quantity: 1, lote: "L1" }],
        payments: [
          { method: "dollars", amount: 6 },
          { method: "divisaElectronica", amount: 4, bank_account_id: "b-1" },
        ],
      }),
    }),
  );

  assert.equal(res.status, 201);

  const filas = driver
    .all(
      "SELECT metodo, moneda, monto_original AS montoOriginal, monto_ves AS montoVes FROM cash_movement_local ORDER BY metodo",
    )
    .map((fila) => ({ ...fila }));

  assert.deepEqual(filas, [
    { metodo: "divisaElectronica", moneda: "USD", montoOriginal: 400, montoVes: 14600 },
    { metodo: "dollars", moneda: "USD", montoOriginal: 600, montoVes: 21900 },
  ]);
});


// D8: un producto que no esta en el catalogo local no se vende a ciegas. Aunque
// el cajero confirme venta sin stock, la compuerta tiene que decir CATALOG_MISSING
// y no dejar orden, ni stock, ni caja, ni outbox.
test("un producto fuera del catalogo local bloquea con CATALOG_MISSING (D8)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-catalogo-missing");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  const antes = estadoBase(driver);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        id: "ORD-D8",
        totalreal: 5,
        totalsystem: 5,
        confirmStockZero: true,
        medications: [{ productId: "P-FANTASMA", name: "Fantasma", price: 5, quantity: 1, lote: "L1" }],
        payments: [{ method: "cash", amount: 5, currency: "VES" }],
      }),
    }),
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "CATALOG_MISSING");
  assert.equal(res.body.productId, "P-FANTASMA");
  assert.deepEqual(estadoBase(driver), antes);
});


// S1/S8: si el proceso muere durante el POST de la nota de credito, la reserva
// queda en blocked. El reintento de Anular tiene que retomar el POST con el
// mismo numero_control en vez de responder "ya encolada" y dejar el turno trabado.
test("una reserva blocked tras un corte se reintenta en vez de quedar trabada (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-blocked");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  driver.run(
    `INSERT INTO outbox (kind, entity_id, payload_json, idempotency_key, state, attempts, created_at)
     VALUES ('transaccion', 'devolucion:ORD-0001', '{}', 'devolucion:ORD-0001', 'blocked', 0, ?)`,
    [NOW],
  );
  const forwarder = forwarderAnulacion((req) => {
    assert.equal(req.data.numero_control, "NC-ORD-0001");
    return ok({ success: true, data: { id: "NC-1" } }, 201);
  });

  const res = await handleOfflineRequest(
    pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.data.alreadyRequested, false);
  assert.equal(forwarder.calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(
    driver.get("SELECT state FROM outbox WHERE idempotency_key = 'devolucion:ORD-0001'").state,
    "pending",
  );
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "refunded");
});


// S1: dos gastos distintos del turno (sin id explicito) no pueden colapsar en el
// mismo movimiento de caja. El id explicito/client_op_id sigue siendo idempotente.
test("dos transacciones de turno sin id explicito no se pisan (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-transaccion-distintas");
  saveLease(driver, leaseAbierto());

  const primero = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: { tipo: "gasto", metodo: "efectivo", moneda: "VES", monto_original: 10, monto_ves: 10, tasa: "36.5" },
    }),
  );
  const segundo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: { tipo: "gasto", metodo: "efectivo", moneda: "VES", monto_original: 25, monto_ves: 25, tasa: "36.5" },
    }),
  );

  assert.equal(primero.status, 201);
  assert.equal(segundo.status, 201);
  assert.notEqual(primero.body.movementId, segundo.body.movementId);
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 2);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'transaccion'").total, 2);

  const conId = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: { id: "op-gasto-1", tipo: "gasto", metodo: "efectivo", moneda: "VES", monto_original: 5, monto_ves: 5, tasa: "36.5" },
    }),
  );
  const repetida = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: { id: "op-gasto-1", tipo: "gasto", metodo: "efectivo", moneda: "VES", monto_original: 5, monto_ves: 5, tasa: "36.5" },
    }),
  );
  assert.equal(conId.body.movementId, repetida.body.movementId);
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 3);
});


// S1: el PIN del agente que autoriza descuento o negativo no puede quedar
// persistido en order_local/outbox ni viajar al backend.
test("el PIN de supervisor no se guarda ni se reenvia en el payload de la venta (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-pin-no-leak");
  configurarPin(driver);
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        medications: [
          { productId: "prod-1", barCode: "7590001", name: "Amoxicilina", price: 10, quantity: 1, lote: "L1", discount: 6 },
        ],
        totalreal: 4,
        totalsystem: 4,
        supervisorPin: PIN,
        payments: [{ method: "cash", amount: 4, currency: "USD" }],
      }),
    }),
  );
  assert.equal(res.status, 201);

  const orden = getLocalOrder(driver, "ORD-0001");
  const objetoOrden = orden.payload.order ?? orden.payload;
  assert.equal("supervisorPin" in objetoOrden, false);
  assert.equal("supervisor_pin" in objetoOrden, false);
  assert.equal("pin" in objetoOrden, false);
  const fila = filasOutbox(driver)[0];
  const payloadCola = JSON.parse(openField(driver, fila.payloadJson));
  const objetoCola = payloadCola.order ?? payloadCola;
  assert.equal("supervisorPin" in objetoCola, false);
  assert.equal("supervisor_pin" in objetoCola, false);
  assert.equal("pin" in objetoCola, false);
});

// S1/D7/R12: la compuerta mira la CANTIDAD de la linea, no solo el stock del lote.
test("una linea que supera el stock de un controlado se bloquea (D7, S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-controlado-cantidad");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-ctl", "7590100", "L1", 1, true)]);
  const antes = estadoBase(driver);

  for (const extra of [{}, { confirmStockZero: true }]) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta({
          ...extra,
          medications: [
            { productId: "prod-ctl", barCode: "7590100", name: "Controlado", price: 6.17, quantity: 3, lote: "L1" },
          ],
        }),
      }),
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.code, "CONTROLLED_WITHOUT_STOCK");
    assert.deepEqual(estadoBase(driver), antes);
  }
});

// S1/E1/R12: pedir mas de lo disponible exige confirmacion, marca negativo y
// alimenta el tope anti abuso; dos lineas del mismo lote suman su cantidad.
test("el sobreconsumo no controlado exige confirmacion y marca la venta en negativo (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-sobreconsumo");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 5)]);
  const antes = estadoBase(driver);

  const sinConfirmar = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        medications: [
          { productId: "prod-1", barCode: "7590001", name: "Amoxicilina", price: 6.17, quantity: 6, lote: "L1" },
        ],
      }),
    }),
  );
  assert.equal(sinConfirmar.status, 409);
  assert.equal(sinConfirmar.body.code, "STOCK_ZERO_CONFIRMATION_REQUIRED");
  assert.deepEqual(estadoBase(driver), antes);

  const confirmada = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        confirmStockZero: true,
        medications: [
          { productId: "prod-1", barCode: "7590001", name: "Amoxicilina", price: 6.17, quantity: 6, lote: "L1" },
        ],
      }),
    }),
  );
  assert.equal(confirmada.status, 201);
  assert.equal(driver.get("SELECT negative_stock AS n FROM order_local WHERE id = 'ORD-0001'").n, 1);
  assert.equal(
    driver.get(
      "SELECT stock_server + (SELECT sum(delta) FROM stock_movement_local WHERE product_id = 'prod-1' AND lote = 'L1') AS stock FROM product_cache WHERE product_id = 'prod-1' AND lote = 'L1'",
    ).stock,
    -1,
  );
});

// S1/C9: sin fiscal_date el Z usa la fecha LOCAL del equipo, no la fecha UTC.
test("el Z offline sin fiscal_date usa la fecha local y no la UTC (S1, C9)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-z-fecha-local");
  saveLease(driver, leaseAbierto());

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/farmacias/farm-1/z-reports",
      body: { z_number: 7, sesion_caja_id: "ses-1", origen: "libro" },
      now: "2026-01-02T01:00:00.000Z",
    }),
  );

  assert.equal(res.status, 201);
  const fila = filasOutbox(driver).find((f) => f.kind === "z.report");
  const payload = JSON.parse(openField(driver, fila.payloadJson));
  assert.equal(payload.registro.fiscal_date, "2026-01-01");
});

// S1/C3: un arqueo ya sincronizado no se puede cambiar sin internet; uno en
// conflicto se rearma con el recuento explicito.
test("un recuento de arqueo sobre la fila done se rechaza y sobre conflict se rearma (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-arqueo-estados");
  saveLease(driver, leaseAbierto());
  const conteo = { efectivo_ves: 100 };

  const primero = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: conteo, now: "2026-01-01T10:00:00.000Z" },
    }),
  );
  assert.equal(primero.status, 201);

  driver.run("UPDATE outbox SET state = 'done' WHERE idempotency_key = 'arqueo:ses-1'");
  const antes = driver.get("SELECT conteo_fisico_json AS c FROM arqueo_local WHERE sesion_caja_id = 'ses-1'").c;

  const sobreDone = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: { efectivo_ves: 120 } },
      now: "2026-01-01T10:05:00.000Z",
    }),
  );
  assert.equal(sobreDone.status, 409);
  assert.equal(sobreDone.body.code, "ARQUEO_ALREADY_SYNCED");
  assert.equal(
    driver.get("SELECT conteo_fisico_json AS c FROM arqueo_local WHERE sesion_caja_id = 'ses-1'").c,
    antes,
  );

  driver.run("UPDATE outbox SET state = 'conflict' WHERE idempotency_key = 'arqueo:ses-1'");
  const sobreConflict = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/arqueos",
      body: { conteo_fisico: { efectivo_ves: 120 } },
      now: "2026-01-01T10:06:00.000Z",
    }),
  );
  assert.equal(sobreConflict.status, 201);
  const fila = driver.get("SELECT state, payload_json AS p FROM outbox WHERE idempotency_key = 'arqueo:ses-1'");
  assert.equal(fila.state, "pending");
  assert.equal(JSON.parse(openField(driver, fila.p)).conteo_fisico.efectivo_ves, 120);
});

// S1: si la nota de credito ya existe en el backend (respuesta perdida), el
// reintento con el mismo numero_control es exito idempotente y no borra la reserva.
test("reintentar una nota de crédito ya emitida se trata como éxito idempotente (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-tray-anular-duplicada");
  await ventaEnConflicto(driver, { numeroControlInterno: "001-001", serieFiscal: "SER-1" });
  const forwarder = forwarderAnulacion(() =>
    ok(
      { success: false, message: "Error en repositorio: Repository(Conflict(\"Ya existe una nota de crédito con ese numero_control\"))" },
      400,
    ),
  );

  const res = await handleOfflineRequest(
    pedido(driver, { path: TRAY_REFUND_PATH, body: { orderId: "ORD-0001", pin: PIN }, forwarder }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.data.alreadyRequested, true);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "refunded");
  const fila = driver.get("SELECT state FROM outbox WHERE idempotency_key = 'devolucion:ORD-0001'");
  assert.equal(fila.state, "pending");
});


// S1: importes negativos no entran al libro local ni al outbox.
test("total, precio o pago negativo se rechaza sin tocar la base (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-importes-negativos");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  const antes = estadoBase(driver);

  const casos = [
    { totalreal: -12.34 },
    { payments: [{ method: "cash", amount: -10, currency: "USD" }] },
    { medications: [{ productId: "prod-1", barCode: "7590001", name: "X", price: -1, quantity: 1, lote: "L1" }] },
  ];
  for (const extra of casos) {
    const res = await handleOfflineRequest(
      pedido(driver, {
        path: "/admin/Orders/insertorder",
        params: { sesion_caja_id: "ses-1" },
        body: cuerpoVenta(extra),
      }),
    );
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.equal(res.body.code, "INVALID_AMOUNT");
    assert.deepEqual(estadoBase(driver), antes);
  }
});


// S1: el listado offline expone el IVA del cache para que el carrito arme la
// factura y el ticket con base/IVA reales.
test("el catalogo offline devuelve el IVA cacheado del producto (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-catalogo-vat");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [
    { ...producto("prod-1", "7590001", "L1", 10), vat: 16 },
  ]);

  const res = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=10",
      method: "GET",
    }),
  );

  assert.equal(res.status, 200);
  const item = res.body.medications.find((m) => m.productId === "prod-1");
  assert.equal(item.vat, 16);
});


// S1: cadena completa offline: el catálogo local entrega el IVA, el carrito lo
// conserva y la orden encolada llega al backend con vat real (si no, la factura
// y el Z de pos80/simple/digital salen exentos).
test("la venta offline conserva el IVA del catálogo en el payload encolado (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "dispatch-iva-cadena");
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [{ ...producto("prod-1", "7590001", "L1", 10), vat: 16 }]);

  const catalogo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Pharmacy/farm-1/medications/cursor?limit=10",
      method: "GET",
    }),
  );
  const item = catalogo.body.medications.find((m) => m.productId === "prod-1");
  assert.equal(item.vat, 16, "el listado offline entrega el IVA del cache");

  const venta = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      params: { sesion_caja_id: "ses-1" },
      body: cuerpoVenta({
        medications: [
          { productId: "prod-1", barCode: "7590001", name: "Amoxicilina", price: 6.17, quantity: 2, lote: "L1", vat: item.vat },
        ],
        totalreal: 12.34,
        totalsystem: 12.34,
        payments: [{ method: "cash", amount: 12.34, currency: "USD" }],
      }),
    }),
  );
  assert.equal(venta.status, 201);

  const fila = filasOutbox(driver).find((f) => f.kind === "order.created");
  const payload = JSON.parse(openField(driver, fila.payloadJson));
  assert.equal(payload.order.medications[0].vat, 16, "el vat viaja al backend");
});

