import test from "node:test";
import assert from "node:assert/strict";

import { enqueue, nextRunnable } from "../outbox/engine.ts";
import { construirPayloadZ } from "../z-report.ts";
import { openBaseDePrueba } from "./testing.mjs";
import { enqueueZReport } from "./z-pending.ts";

// Z pendiente en el outbox (S15, C9 / §10 de `pos-offline-desktop.md`).
//
// El Z capturado sin red queda encolado como `z.report` con una clave estable por
// sesion + fecha + numero de Z: reintentar tras un crash no lo registra dos veces.
// El orden FIFO lo deja despues de las ventas y antes del cierre.

const T0 = "2026-01-01T10:00:00.000Z";

function entradaZ(overrides = {}) {
  return {
    modo: "maquina_fiscal",
    farmaciaId: "farm-1",
    fecha: "2026-11-14",
    numeroZ: 42,
    lecturaMaquina: { total: 2420, exento: 1000, base: 1210, iva: 210, doc_to: "844" },
    totales: { total: 2420, exento: 1000, base: 1210, iva: 210 },
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agenteId: "agente-1",
    ...overrides,
  };
}

// S15/C9: una maquina fiscal sin lectura de maquina no se encola: el backend
// persiste esa lectura tal cual y encolarla vacia perderia el unico respaldo.
test("enqueueZReport rechaza un Z de maquina_fiscal sin lectura de maquina (S15, C9)", async (t) => {
  const driver = await openBaseDePrueba(t, "z-pending-sin-lectura");

  assert.throws(
    () => enqueueZReport(driver, entradaZ({ lecturaMaquina: null }), { now: T0 }),
    /lecturaMaquina/,
  );

  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
});

// S15: en pos80/libro no hay lectura de maquina y el Z se encola igual.
test("enqueueZReport acepta pos80 y libro sin lectura de maquina (S15)", async (t) => {
  const driver = await openBaseDePrueba(t, "z-pending-otros");

  const pos80 = enqueueZReport(
    driver,
    entradaZ({ modo: "pos80", lecturaMaquina: null }),
    { now: T0 },
  );
  const libro = enqueueZReport(
    driver,
    entradaZ({ modo: "libro", lecturaMaquina: null, numeroZ: null }),
    { now: T0 },
  );

  assert.equal(pos80.kind, "z.report");
  assert.equal(libro.kind, "z.report");
  assert.equal(pos80.idempotencyKey.startsWith("z.report:"), true);
  assert.equal(libro.idempotencyKey.startsWith("z.report:"), true);
  assert.notEqual(pos80.idempotencyKey, libro.idempotencyKey);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 2);
});

// A6/C9: dos intentos del mismo Z (reintento tras crash) devuelven la misma fila
// con el mismo seq, sin duplicar el registro en el backend.
test("enqueueZReport dos veces con la misma clave no duplica (A6, C9)", async (t) => {
  const driver = await openBaseDePrueba(t, "z-pending-idempotente");
  const input = entradaZ();

  const primera = enqueueZReport(driver, input, { now: T0 });
  const segunda = enqueueZReport(driver, input, { now: T0 });

  assert.equal(segunda.seq, primera.seq);
  assert.equal(segunda.idempotencyKey, primera.idempotencyKey);
  assert.deepEqual(segunda.payload, construirPayloadZ(input));
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 1);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'z.report'").total, 1);
});

// §7.1: el Z se encola despues de las ventas y el FIFO lo devuelve detras de
// ellas. El cierre (o el Z) nunca se adelanta a la venta que lo alimenta.
test("el Z encolado queda FIFO detras de las ventas (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "z-pending-fifo");

  const venta1 = enqueue(driver, {
    kind: "order.created",
    entityId: "ORD-0001",
    payload: { id: "ORD-0001" },
    idempotencyKey: "ORD-0001",
    now: T0,
  });
  const venta2 = enqueue(driver, {
    kind: "order.created",
    entityId: "ORD-0002",
    payload: { id: "ORD-0002" },
    idempotencyKey: "ORD-0002",
    now: T0,
  });
  const z = enqueueZReport(driver, entradaZ(), { now: T0 });

  assert.ok(z.seq > venta1.seq);
  assert.ok(z.seq > venta2.seq);

  const primera = nextRunnable(driver, T0);
  assert.equal(primera.seq, venta1.seq);
  assert.equal(primera.kind, "order.created");
});
