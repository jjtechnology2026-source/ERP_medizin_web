import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import {
  addCashMovement,
  expectedTotals,
  loadArqueo,
  saveArqueo,
} from "./cash-ledger.ts";

// Arqueo offline (S6 / caso C3 de `odd/tasks/pos-offline-desktop.md`). El libro
// local guarda TODO el turno: la plata que se movio mientras no habia red es
// justamente lo que el arqueo tiene que poder reconstruir.

function movimiento(overrides = {}) {
  return {
    sesionCajaId: "ses-1",
    orderId: "ORD-0001",
    tipo: "venta",
    metodo: "efectivo",
    moneda: "VES",
    montoOriginal: 1000,
    montoVes: 1000,
    tasa: "36.5000",
    deviceTime: "2026-01-01T10:00:00.000Z",
    ...overrides,
  };
}

// S6: el mismo cobro dos veces (reintento, doble clic) es UN movimiento.
test("addCashMovement es idempotente por orden, tipo, metodo y moneda (S6, D12)", async (t) => {
  const driver = await openBaseDePrueba(t, "caja-idempotente");

  const primera = addCashMovement(driver, movimiento());
  const segunda = addCashMovement(driver, movimiento());

  assert.equal(segunda.id, primera.id);

  const filas = driver.get("SELECT count(*) AS total FROM cash_movement_local");
  assert.equal(filas.total, 1);
});

// S6: el esperado suma por metodo y por moneda, y no descarta nada del turno.
//
// Regla exacta que se implementa y se afirma aqui: `expectedTotals` suma TODAS
// las filas del turno, sincronizadas o no (`synced_at` puede ser NULL: es el caso
// normal offline). Una anulacion NO borra filas: entra como contramovimiento con
// monto negativo, asi que la suma ya la descuenta. Lo unico que se excluye es lo
// que pertenece a otro turno.
test("expectedTotals suma por metodo y moneda todas las filas del turno (S6)", async (t) => {
  const driver = await openBaseDePrueba(t, "caja-totales");

  addCashMovement(driver, movimiento({ orderId: "ORD-0001", montoOriginal: 1000, montoVes: 1000 }));
  addCashMovement(
    driver,
    movimiento({ orderId: "ORD-0002", montoOriginal: 500, montoVes: 500 }),
  );
  addCashMovement(
    driver,
    movimiento({
      orderId: "ORD-0003",
      metodo: "pago_movil",
      montoOriginal: 2000,
      montoVes: 2000,
    }),
  );
  addCashMovement(
    driver,
    movimiento({
      orderId: "ORD-0004",
      metodo: "efectivo",
      moneda: "USD",
      montoOriginal: 300,
      montoVes: 10950,
      tasa: "36.5000",
    }),
  );
  // Anulacion: contramovimiento negativo, no un borrado.
  addCashMovement(
    driver,
    movimiento({ orderId: "ORD-0005", tipo: "anulacion", montoOriginal: -500, montoVes: -500 }),
  );
  // Otro turno: no entra en este arqueo.
  addCashMovement(
    driver,
    movimiento({ sesionCajaId: "ses-2", orderId: "ORD-9999", montoOriginal: 777, montoVes: 777 }),
  );

  const totales = expectedTotals(driver, "ses-1");

  assert.deepEqual(
    totales.lines.map((linea) => [
      linea.metodo,
      linea.moneda,
      linea.count,
      linea.montoOriginal,
      linea.montoVes,
    ]),
    [
      ["efectivo", "USD", 1, 300, 10950],
      ["efectivo", "VES", 3, 1000, 1000],
      ["pago_movil", "VES", 1, 2000, 2000],
    ],
  );

  assert.deepEqual(
    totales.byMoneda.map((linea) => [linea.moneda, linea.montoOriginal, linea.montoVes]),
    [
      ["USD", 300, 10950],
      ["VES", 3000, 3000],
    ],
  );

  assert.equal(totales.totalVes, 13950);
});

// S6: un turno sin movimientos no inventa plata.
test("expectedTotals de un turno sin movimientos da cero (S6)", async (t) => {
  const driver = await openBaseDePrueba(t, "caja-vacia");

  const totales = expectedTotals(driver, "ses-1");

  assert.deepEqual(totales.lines, []);
  assert.deepEqual(totales.byMoneda, []);
  assert.equal(totales.totalVes, 0);
});

// C3: el arqueo con diferencia se guarda local tal cual y se puede volver a leer.
test("saveArqueo guarda el conteo y loadArqueo lo devuelve (C3)", async (t) => {
  const driver = await openBaseDePrueba(t, "arqueo");

  assert.equal(loadArqueo(driver, "ses-1"), null);

  const conteo = { efectivoVes: 3500, pagoMovilVes: 2000, observacion: "faltan 200" };
  const diferencia = { efectivoVes: -200 };

  saveArqueo(driver, {
    sesionCajaId: "ses-1",
    conteoFisico: conteo,
    diferencia,
    now: "2026-01-01T12:00:00.000Z",
  });

  const guardado = loadArqueo(driver, "ses-1");
  assert.deepEqual(guardado.conteoFisico, conteo);
  assert.deepEqual(guardado.diferencia, diferencia);
  assert.equal(guardado.createdAt, "2026-01-01T12:00:00.000Z");
  assert.equal(guardado.syncedAt, null);

  // Un segundo arqueo del mismo turno reemplaza, no duplica (sesion_caja_id es PK).
  saveArqueo(driver, {
    sesionCajaId: "ses-1",
    conteoFisico: { efectivoVes: 3400 },
    now: "2026-01-01T12:30:00.000Z",
  });

  assert.deepEqual(loadArqueo(driver, "ses-1").conteoFisico, { efectivoVes: 3400 });
  assert.equal(loadArqueo(driver, "ses-1").diferencia, null);

  const filas = driver.get("SELECT count(*) AS total FROM arqueo_local");
  assert.equal(filas.total, 1);
});
