import test from "node:test";
import assert from "node:assert/strict";

import { effectiveStock, upsertProducts } from "./repos/catalog.ts";
import { createLocalOrder, getLocalOrder, setOrderStatus } from "./repos/orders.ts";
import { claim, enqueue, markConflict, markFailed } from "./outbox/engine.ts";
import { openBaseDePrueba } from "./repos/testing.mjs";
import { addCashMovement, expectedTotals } from "./repos/cash-ledger.ts";
import { completarVenta, exitAvailability, sustituirLinea } from "./tray-exits.ts";
import { openField } from "./db/field-crypto.ts";

// Salidas legales de la bandeja (S16, S17 / casos D5, D6, H4 de
// `odd/tasks/pos-offline-desktop.md`). Lo que se prueba es el estado que queda
// escrito en la base local: orden, lineas, stock, total y outbox. Un rechazo no
// puede dejar nada a medias.

const T0 = "2026-01-01T10:00:00.000Z";
const T1 = "2026-01-01T10:05:00.000Z";

function producto(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function modeloOrden(overrides = {}) {
  return {
    id: "ORD-0001",
    date: "2026-01-01T09:59:00.000Z",
    idAgent: "agente-1",
    idPharmacy: "farm-1",
    medications: [
      { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 2, lote: "L1", vat: 0 },
      { barCode: "7590003", name: "Paracetamol", price: 3, quantity: 1, lote: "L3", vat: 0 },
    ],
    totalreal: 15.34,
    totalsystem: 15.34,
    rate: 36.5,
    payments: [{ method: "cash", amount: 15.34, currency: "USD" }],
    saleStatus: "Completed",
    saleType: "Local",
    ...overrides,
  };
}

function ordenBase(overrides = {}) {
  return {
    id: "ORD-0001",
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 1534,
    currency: "USD",
    rate: "36.5",
    deviceTime: "2026-01-01T09:59:00.000Z",
    createdAt: "2026-01-01T10:00:00.000Z",
    payload: { sesionCajaId: "ses-1", order: modeloOrden() },
    items: [
      { productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 },
      { productId: "prod-3", lote: "L3", qty: 1, price: 300, total: 300 },
    ],
    ...overrides,
  };
}

function prepararProductos(driver) {
  upsertProducts(driver, [
    producto(),
    producto({
      productId: "prod-2",
      lote: "L2",
      barCode: "7590002",
      name: "Ibuprofeno 400 mg",
      price: 900,
      basePrice: 700,
      stockServer: 5,
    }),
    producto({
      productId: "prod-3",
      lote: "L3",
      barCode: "7590003",
      name: "Paracetamol 500 mg",
      price: 300,
      basePrice: 200,
      stockServer: 7,
    }),
  ]);
}

function prepararVenta(driver, overrides = {}) {
  prepararProductos(driver);
  createLocalOrder(driver, ordenBase(overrides));

  const item = enqueue(driver, {
    kind: "order.created",
    entityId: "ORD-0001",
    payload: { sesionCajaId: "ses-1", order: modeloOrden() },
    idempotencyKey: "ORD-0001",
    now: T0,
  });

  // Intentos previos al conflicto: el rearme tiene que volver a cero.
  claim(driver, item.seq, T0);
  markFailed(driver, item.seq, "timeout del backend", T0);
  claim(driver, item.seq, T1);
  markConflict(driver, item.seq, "producto desactivado en el servidor");
  setOrderStatus(driver, "ORD-0001", "conflict", {
    lastError: "producto desactivado en el servidor",
  });

  return item;
}

/** Foto de las tablas que una salida legal puede tocar. */
function foto(driver) {
  return {
    ordenes: driver.all("SELECT * FROM order_local ORDER BY id").map((fila) => ({ ...fila })),
    lineas: driver
      .all("SELECT * FROM order_item_local ORDER BY order_id, product_id, lote")
      .map((fila) => ({ ...fila })),
    stock: driver
      .all("SELECT * FROM stock_movement_local ORDER BY id")
      .map((fila) => ({ ...fila })),
    caja: driver
      .all("SELECT * FROM cash_movement_local ORDER BY id")
      .map((fila) => ({ ...fila })),
    outbox: driver
      .all("SELECT * FROM outbox ORDER BY seq")
      .map((fila) => ({ ...fila })),
  };
}

/* ------------------------------------------------------------------ */
/* Matriz de disponibilidad (S16, S17)                                 */
/* ------------------------------------------------------------------ */

test("con conflicto y sin comprobante fiscal, Completar y Sustituir se habilitan con red (S16, S17)", () => {
  const matriz = exitAvailability(
    { status: "conflict", fiscalNumeroControl: null, fiscalSerie: null },
    { online: true },
  );

  assert.deepEqual(Object.keys(matriz).sort(), [
    "anular-devolucion",
    "completar",
    "sustituir",
  ]);
  assert.equal(matriz.completar.enabled, true);
  assert.equal(matriz.sustituir.enabled, true);
  assert.equal(matriz["anular-devolucion"].enabled, false);
  assert.match(matriz["anular-devolucion"].reason, /comprobante fiscal/i);
  assert.match(matriz["anular-devolucion"].reason, /factura/i);
});

test("con comprobante fiscal, Sustituir queda bloqueado y Anular con devolución se habilita (S17)", () => {
  for (const fiscal of [
    { fiscalNumeroControl: "001-001", fiscalSerie: null },
    { fiscalNumeroControl: null, fiscalSerie: "SER-1" },
    { fiscalNumeroControl: "001-002", fiscalSerie: "SER-1" },
  ]) {
    const matriz = exitAvailability({ status: "conflict", ...fiscal }, { online: true });

    assert.equal(matriz.completar.enabled, true, `fiscal: ${JSON.stringify(fiscal)}`);
    assert.equal(matriz.sustituir.enabled, false, `fiscal: ${JSON.stringify(fiscal)}`);
    assert.match(matriz.sustituir.reason, /comprobante fiscal/i);
    assert.match(matriz.sustituir.reason, /anular/i);
    assert.equal(matriz["anular-devolucion"].enabled, true, `fiscal: ${JSON.stringify(fiscal)}`);
  }
});

test("una venta rechazada tiene la misma matriz que una en conflicto", () => {
  const sinFiscal = exitAvailability(
    { status: "rejected", fiscalNumeroControl: null, fiscalSerie: null },
    { online: true },
  );
  const conFiscal = exitAvailability(
    { status: "rejected", fiscalNumeroControl: "001-001", fiscalSerie: "SER-1" },
    { online: true },
  );

  assert.equal(sinFiscal.completar.enabled, true);
  assert.equal(sinFiscal.sustituir.enabled, true);
  assert.equal(conFiscal.sustituir.enabled, false);
  assert.equal(conFiscal["anular-devolucion"].enabled, true);
});

test("sin red las tres salidas quedan deshabilitadas con un motivo legible (§8)", () => {
  const sinFiscal = exitAvailability(
    { status: "conflict", fiscalNumeroControl: null, fiscalSerie: null },
    { online: false },
  );
  const conFiscal = exitAvailability(
    { status: "conflict", fiscalNumeroControl: "001-001", fiscalSerie: "SER-1" },
    { online: false },
  );

  assert.equal(sinFiscal.completar.enabled, false);
  assert.match(sinFiscal.completar.reason, /internet|conexión/i);
  assert.equal(sinFiscal.sustituir.enabled, false);
  assert.match(sinFiscal.sustituir.reason, /internet|conexión/i);

  assert.equal(conFiscal["anular-devolucion"].enabled, false);
  assert.match(conFiscal["anular-devolucion"].reason, /internet|conexión/i);
  assert.equal(conFiscal.sustituir.enabled, false);
  assert.match(conFiscal.sustituir.reason, /comprobante fiscal/i);

  for (const matriz of [sinFiscal, conFiscal]) {
    for (const [id, salida] of Object.entries(matriz)) {
      assert.equal(salida.enabled, false, id);
      assert.equal(typeof salida.reason, "string", id);
      assert.ok(salida.reason.length > 10, `motivo demasiado corto: ${id}`);
    }
  }
});

test("con la devolución ya emitida, las tres salidas quedan deshabilitadas (D5)", () => {
  const matriz = exitAvailability(
    {
      status: "conflict",
      fiscalNumeroControl: "001-001",
      fiscalSerie: "SER-1",
      refundRequested: true,
    },
    { online: true },
  );

  for (const [id, salida] of Object.entries(matriz)) {
    assert.equal(salida.enabled, false, id);
    assert.match(salida.reason, /nota de crédito/i, id);
  }
});

test("completar y sustituir se rechazan si la venta ya tiene la devolución encolada (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-devolucion-marcada");
  prepararVenta(driver);
  enqueue(driver, {
    kind: "transaccion",
    entityId: "devolucion:ORD-0001",
    idempotencyKey: "devolucion:ORD-0001",
    payload: { tipo: "devolucion" },
    now: T0,
  });
  const antes = foto(driver);

  assert.throws(() => completarVenta(driver, "ORD-0001", T1), /nota de crédito/i);
  assert.deepEqual(foto(driver), antes);
  assert.throws(
    () =>
      sustituirLinea(driver, {
        orderId: "ORD-0001",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
        now: T1,
      }),
    /nota de crédito/i,
  );
  assert.deepEqual(foto(driver), antes);
});

test("una venta que no está en conflicto no ofrece ninguna salida", () => {
  for (const status of ["pending", "syncing", "synced", "draft"]) {
    const matriz = exitAvailability(
      { status, fiscalNumeroControl: null, fiscalSerie: null },
      { online: true },
    );

    for (const [id, salida] of Object.entries(matriz)) {
      assert.equal(salida.enabled, false, `${status}/${id}`);
      assert.equal(typeof salida.reason, "string", `${status}/${id}`);
      assert.ok(salida.reason.length > 10, `${status}/${id}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Completar: reenvía la MISMA orden (S16)                             */
/* ------------------------------------------------------------------ */

test("completar rearma la orden en conflicto y su fila del outbox (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-completar");
  const item = prepararVenta(driver);

  // Otra fila de la cola no se toca.
  const otra = enqueue(driver, {
    kind: "order.created",
    entityId: "ORD-0002",
    payload: { id: "ORD-0002" },
    idempotencyKey: "ORD-0002",
    now: T0,
  });

  const orden = completarVenta(driver, "ORD-0001", "2026-01-01T10:10:00.000Z");

  assert.equal(orden.status, "pending");
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");

  const fila = driver.get(
    `SELECT state, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError
       FROM outbox WHERE seq = ?`,
    [item.seq],
  );
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
  assert.equal(fila.nextAttemptAt, null);
  assert.equal(fila.lastError, "producto desactivado en el servidor");

  const intacta = driver.get("SELECT state, attempts FROM outbox WHERE seq = ?", [otra.seq]);
  assert.equal(intacta.state, "pending");
  assert.equal(intacta.attempts, 0);

  // El mismo id y la misma clave de idempotencia: no se crea otra orden.
  assert.equal(driver.get("SELECT count(*) AS total FROM order_local").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 2);
});

test("completar también rearma una venta rechazada (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-completar-rechazada");
  const item = prepararVenta(driver);
  setOrderStatus(driver, "ORD-0001", "rejected", { lastError: "rechazada" });

  const orden = completarVenta(driver, "ORD-0001", T1);

  assert.equal(orden.status, "pending");
  const fila = driver.get("SELECT state, attempts FROM outbox WHERE seq = ?", [item.seq]);
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
});

test("completar rechaza una venta que no está en conflicto sin tocar la base (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-completar-pendiente");
  prepararVenta(driver);
  setOrderStatus(driver, "ORD-0001", "pending");
  driver.run("UPDATE outbox SET attempts = 3 WHERE entity_id = 'ORD-0001'");
  const antes = foto(driver);

  assert.throws(() => completarVenta(driver, "ORD-0001", T1), /conflicto o rechazada/i);
  assert.deepEqual(foto(driver), antes);
});

test("completar no rearma una fila en done y deja la orden como estaba (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-completar-done");
  prepararVenta(driver);
  driver.run("UPDATE outbox SET state = 'done' WHERE entity_id = 'ORD-0001'");
  const antes = foto(driver);

  assert.throws(() => completarVenta(driver, "ORD-0001", T1), /no est|conflict/i);
  assert.deepEqual(foto(driver), antes);
});

test("completar sin fila del outbox falla y no toca la orden (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-completar-sin-outbox");
  prepararVenta(driver);
  driver.run("DELETE FROM outbox WHERE entity_id = 'ORD-0001'");
  const antes = foto(driver);

  assert.throws(() => completarVenta(driver, "ORD-0001", T1), /no existe/i);
  assert.deepEqual(foto(driver), antes);
});

/* ------------------------------------------------------------------ */
/* Sustituir: solo sin comprobante fiscal (S17)                        */
/* ------------------------------------------------------------------ */

test("sustituir cambia la linea, el stock, el total y el payload de reenvio (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir");
  const item = prepararVenta(driver);

  const orden = sustituirLinea(driver, {
    orderId: "ORD-0001",
    from: { productId: "prod-1", lote: "L1" },
    to: { productId: "prod-2", lote: "L2", qty: 3 },
    now: "2026-01-01T10:10:00.000Z",
  });

  // La linea vieja se reemplaza por la nueva con el precio del cache (900).
  assert.deepEqual(
    orden.items.map((linea) => [linea.productId, linea.lote, linea.qty, linea.price, linea.total]),
    [
      ["prod-2", "L2", 3, 900, 2700],
      ["prod-3", "L3", 1, 300, 300],
    ],
  );
  assert.equal(orden.total, 3000);
  assert.equal(orden.status, "pending");

  // El movimiento de stock viejo se retira y entra el nuevo con el id del esquema.
  const movimientos = driver
    .all(
      `SELECT id, product_id AS productId, lote, delta, reason, order_id AS orderId, synced_at AS syncedAt
         FROM stock_movement_local ORDER BY id`,
    )
    .map((fila) => ({ ...fila }));
  assert.deepEqual(movimientos, [
    {
      id: "mov:ORD-0001:prod-2:L2",
      productId: "prod-2",
      lote: "L2",
      delta: -3,
      reason: "sale",
      orderId: "ORD-0001",
      syncedAt: null,
    },
    {
      id: "mov:ORD-0001:prod-3:L3",
      productId: "prod-3",
      lote: "L3",
      delta: -1,
      reason: "sale",
      orderId: "ORD-0001",
      syncedAt: null,
    },
  ]);

  // El stock efectivo viejo se restaura y el nuevo se descuenta.
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 10);
  assert.equal(effectiveStock(driver, "prod-2", "L2"), 2);
  assert.equal(effectiveStock(driver, "prod-3", "L3"), 6);

  // La orden vuelve a la cola con la misma clave de idempotencia.
  const fila = driver.get(
    `SELECT state, attempts, next_attempt_at AS nextAttemptAt, payload_json AS payloadJson
       FROM outbox WHERE seq = ?`,
    [item.seq],
  );
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
  assert.equal(fila.nextAttemptAt, null);

  // El payload que se reenvía lleva la linea sustituida y el total nuevo.
  const payload = JSON.parse(openField(driver, fila.payloadJson));
  assert.equal(payload.order.totalreal, 30);
  assert.equal(payload.order.totalsystem, 30);
  assert.deepEqual(
    payload.order.medications.map((med) => ({
      barCode: med.barCode,
      name: med.name,
      price: med.price,
      quantity: med.quantity,
      lote: med.lote,
    })),
    [
      {
        barCode: "7590002",
        name: "Ibuprofeno 400 mg",
        price: 9,
        quantity: 3,
        lote: "L2",
      },
      {
        barCode: "7590003",
        name: "Paracetamol",
        price: 3,
        quantity: 1,
        lote: "L3",
      },
    ],
  );
});

test("sustituir con comprobante fiscal se rechaza sin escribir nada (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-fiscal");
  prepararVenta(driver, {
    fiscalNumeroControl: "001-001",
    fiscalSerie: "SER-1",
  });
  const antes = foto(driver);

  assert.throws(
    () =>
      sustituirLinea(driver, {
        orderId: "ORD-0001",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
        now: T1,
      }),
    /comprobante fiscal/i,
  );
  assert.deepEqual(foto(driver), antes);
});

test("sustituir una venta que no está en conflicto se rechaza sin escribir nada (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-estado");
  prepararVenta(driver);
  setOrderStatus(driver, "ORD-0001", "pending");
  const antes = foto(driver);

  assert.throws(
    () =>
      sustituirLinea(driver, {
        orderId: "ORD-0001",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
        now: T1,
      }),
    /conflicto o rechazada/i,
  );
  assert.deepEqual(foto(driver), antes);
});

test("sustituir rechaza linea inexistente, producto fuera del cache y cantidad invalida sin tocar la base (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-entradas");
  prepararVenta(driver);
  const antes = foto(driver);

  const casos = [
    [
      { from: { productId: "prod-9", lote: "L9" }, to: { productId: "prod-2", lote: "L2", qty: 1 } },
      /no tiene una línea/i,
    ],
    [
      { from: { productId: "prod-1", lote: "L1" }, to: { productId: "prod-9", lote: "L9", qty: 1 } },
      /catálogo local/i,
    ],
    [
      { from: { productId: "prod-1", lote: "L1" }, to: { productId: "prod-2", lote: "L2", qty: 0 } },
      /cantidad/i,
    ],
    [
      { from: { productId: "prod-1", lote: "L1" }, to: { productId: "prod-2", lote: "L2", qty: 1.5 } },
      /cantidad/i,
    ],
    [
      // Ya existe una linea del producto de reemplazo: no se puede duplicar la PK.
      { from: { productId: "prod-1", lote: "L1" }, to: { productId: "prod-3", lote: "L3", qty: 1 } },
      /ya tiene una línea/i,
    ],
  ];

  for (const [cambio, errorEsperado] of casos) {
    assert.throws(
      () =>
        sustituirLinea(driver, {
          orderId: "ORD-0001",
          now: T1,
          ...cambio,
        }),
      errorEsperado,
    );
    assert.deepEqual(foto(driver), antes, `la base cambió con ${JSON.stringify(cambio)}`);
  }
});

test("sustituir con un solo pago ajusta su monto al total nuevo (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-pago-unico");
  prepararVenta(driver);

  sustituirLinea(driver, {
    orderId: "ORD-0001",
    from: { productId: "prod-1", lote: "L1" },
    to: { productId: "prod-2", lote: "L2", qty: 3 },
    now: T1,
  });

  const payload = JSON.parse(
    openField(driver, driver.get("SELECT payload_json AS p FROM outbox WHERE entity_id = 'ORD-0001'").p),
  );
  const pagos = payload.order.payments;
  assert.equal(pagos.length, 1);
  assert.equal(pagos[0].amount, 30);
  assert.equal(pagos[0].amount, payload.order.totalreal);
});

test("sustituir con varios pagos ajusta el último para que la suma sea el totalreal (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-pagos-varios");
  const modelo = modeloOrden({
    payments: [
      { method: "cash", amount: 10, currency: "USD" },
      { method: "card", amount: 5.34, currency: "USD" },
    ],
  });
  prepararVenta(driver, { payload: { sesionCajaId: "ses-1", order: modelo } });
  driver.run("UPDATE outbox SET payload_json = ? WHERE entity_id = 'ORD-0001'", [
    JSON.stringify({ sesionCajaId: "ses-1", order: modelo }),
  ]);

  sustituirLinea(driver, {
    orderId: "ORD-0001",
    from: { productId: "prod-1", lote: "L1" },
    to: { productId: "prod-2", lote: "L2", qty: 3 },
    now: T1,
  });

  const payload = JSON.parse(
    openField(driver, driver.get("SELECT payload_json AS p FROM outbox WHERE entity_id = 'ORD-0001'").p),
  );
  const pagos = payload.order.payments;
  assert.deepEqual(pagos.map((pago) => pago.method), ["cash", "card"]);
  assert.equal(pagos[0].amount, 10);
  assert.equal(pagos[1].amount, 20);
  assert.equal(
    pagos.reduce((suma, pago) => suma + pago.amount, 0),
    payload.order.totalreal,
  );
});

test("sustituir sin pagos en el payload falla y no toca la base (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-sin-pagos");
  const modelo = modeloOrden({ payments: [] });
  prepararVenta(driver, { payload: { sesionCajaId: "ses-1", order: modelo } });
  driver.run("UPDATE outbox SET payload_json = ? WHERE entity_id = 'ORD-0001'", [
    JSON.stringify({ sesionCajaId: "ses-1", order: modelo }),
  ]);
  const antes = foto(driver);

  assert.throws(
    () =>
      sustituirLinea(driver, {
        orderId: "ORD-0001",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
        now: T1,
      }),
    /pagos/i,
  );
  assert.deepEqual(foto(driver), antes);
});

test("sustituir sin fila de outbox en conflicto revierte la linea y el stock (S17)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-outbox");
  prepararVenta(driver);
  driver.run("UPDATE outbox SET state = 'done' WHERE entity_id = 'ORD-0001'");
  const antes = foto(driver);

  assert.throws(
    () =>
      sustituirLinea(driver, {
        orderId: "ORD-0001",
        from: { productId: "prod-1", lote: "L1" },
        to: { productId: "prod-2", lote: "L2", qty: 1 },
        now: T1,
      }),
    /no est|conflict/i,
  );
  assert.deepEqual(foto(driver), antes);
});

// S1/C3: Sustituir cambia el total y los pagos del payload; los movimientos de
// caja de la venta tienen que quedar con el monto nuevo o el arqueo muestra una
// diferencia fantasma.
test("sustituir recalcula el movimiento de caja de la venta para el arqueo (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "tray-sustituir-caja");
  prepararVenta(driver);
  addCashMovement(driver, {
    sesionCajaId: "ses-1",
    orderId: "ORD-0001",
    tipo: "venta",
    metodo: "cash",
    moneda: "USD",
    montoOriginal: 1534,
    montoVes: 55991,
    tasa: "36.5",
    deviceTime: T0,
  });

  sustituirLinea(driver, {
    orderId: "ORD-0001",
    from: { productId: "prod-1", lote: "L1" },
    to: { productId: "prod-2", lote: "L2", qty: 3 },
    now: "2026-01-01T10:10:00.000Z",
  });

  const movimientos = driver
    .all(
      "SELECT id, metodo, moneda, monto_original AS montoOriginal, monto_ves AS montoVes FROM cash_movement_local ORDER BY id",
    )
    .map((fila) => ({ ...fila }));

  assert.deepEqual(movimientos, [
    {
      id: "cm:ORD-0001:venta:cash:USD",
      metodo: "cash",
      moneda: "USD",
      montoOriginal: 3000,
      montoVes: 109500,
    },
  ]);
  assert.equal(expectedTotals(driver, "ses-1").totalVes, 109500);
});

