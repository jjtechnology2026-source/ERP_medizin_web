import test from "node:test";
import assert from "node:assert/strict";

import { enqueue } from "../outbox/engine.ts";
import { effectiveStock, markLotCounted, upsertProducts } from "../repos/catalog.ts";
import { createLocalOrder, getLocalOrder } from "../repos/orders.ts";
import { openBaseDePrueba } from "../repos/testing.mjs";
import { applyConfirmOutcome, wrapTransportWithEffects } from "./apply.ts";
import { runSyncCycle } from "./engine.ts";
import { countUncountedNegatives } from "../../server/status.ts";
import { isLeaseUsable, loadLease, saveLease } from "../repos/lease.ts";
import { readUpdateGate } from "../../server/update-gate.ts";
import { transporteFalso } from "./testing.mjs";

// Efectos locales de la confirmacion (S2, S11 / casos A6, E2, D9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// §7.3/§6.2: el confirm no solo cierra la fila del outbox, tiene que dejar el
// turno contable coherente:
// - `applied` -> la venta queda `synced` y sus movimientos de stock dejan de
//   restar del stock efectivo (`synced_at` puesto).
// - `rejected_no_stock` -> `synced_incident` (negativo auditado, S11) y tambien
//   `synced`: el backend ya la tiene, el problema es del registro de stock.
// - `conflict` -> `conflict`: la resuelve una persona, el movimiento local NO se
//   marca porque el backend no lo aplico.
// - `pending` -> no se toca nada: todavia no paso nada que contar.
//
// El wrapper es el que aplica esto DENTRO del ciclo, y sin cambiar cuando el
// motor corta: el corte lo sigue decidiendo el motor (red / conflicto / vacio).

const T0 = "2026-01-01T10:00:00.000Z";
const T1 = "2026-01-01T10:05:00.000Z";

function producto(productId, lote, stockServer) {
  return {
    productId,
    pharmacyId: "farm-1",
    lote,
    barCode: productId === "prod-1" ? "7590001" : "7590002",
    name: `Producto ${productId}`,
    price: 617,
    basePrice: 500,
    stockServer,
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
  };
}

/** Venta con dos lineas, ya guardada, con su fila en el outbox. */
function ventaConOutbox(driver, id = "ORD-0001") {
  createLocalOrder(driver, {
    id,
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 1851,
    currency: "VES",
    rate: "36.5000",
    deviceTime: T0,
    createdAt: T0,
    payload: { id },
    items: [
      { productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 },
      { productId: "prod-2", lote: "L2", qty: 1, price: 617, total: 617 },
    ],
    payments: [
      { metodo: "efectivo", moneda: "VES", montoOriginal: 1851, montoVes: 1851, tasa: "36.5000" },
    ],
  });

  return enqueue(driver, {
    kind: "order.created",
    entityId: id,
    payload: { id },
    idempotencyKey: id,
    now: T0,
  });
}

/** Venta con stock efectivo 0: nace con `negative_stock` persistido (T26). */
function ventaConOutboxNegativa(driver, id = "ORD-0001") {
  createLocalOrder(driver, {
    id,
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 1234,
    currency: "USD",
    rate: "36.5000",
    deviceTime: T0,
    createdAt: T0,
    negativeStock: true,
    payload: { id },
    items: [{ productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 }],
    payments: [
      { metodo: "efectivo", moneda: "VES", montoOriginal: 1234, montoVes: 1234, tasa: "36.5000" },
    ],
  });

  return enqueue(driver, {
    kind: "order.created",
    entityId: id,
    payload: { id },
    idempotencyKey: id,
    now: T0,
  });
}

function movimientos(driver) {
  return driver.all(
    `SELECT product_id AS productId, lote, synced_at AS syncedAt
       FROM stock_movement_local ORDER BY product_id ASC`,
  );
}

/* ------------------------------------------------------------------ */
/* Los tres resultados finales                                         */
/* ------------------------------------------------------------------ */

// §6.2/S11: con `applied` la venta y su stock quedan sincronizados. Los dos
// movimientos (no uno) dejan de restar del stock efectivo.
test("applied deja la venta synced y marca sus movimientos de stock (§6.2)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-aplicado");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  const item = ventaConOutbox(driver);

  // Antes de confirmar, lo vendido resta del stock efectivo (§6.1).
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 8);
  assert.equal(effectiveStock(driver, "prod-2", "L2"), 4);

  applyConfirmOutcome(driver, item, { status: "applied" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "synced");

  const filas = movimientos(driver);
  assert.equal(filas.length, 2);
  for (const fila of filas) {
    assert.equal(fila.syncedAt, T1, `${fila.productId} quedo marcado como sincronizado`);
  }

  // Un movimiento marcado ya volvio al backend: no se resta dos veces. El
  // snapshot nuevo entra por `upsertProducts`, no por aca.
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 10);
  assert.equal(effectiveStock(driver, "prod-2", "L2"), 5);
});

// S11/E2: el backend no tenia stock. La venta se aplico igual con negativo
// auditado: `synced_incident`, y el stock local tambien queda sincronizado porque
// el backend ya la registro.
test("rejected_no_stock deja la venta synced_incident y marca el stock (S11, E2)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-incidente");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  const item = ventaConOutbox(driver);

  applyConfirmOutcome(driver, item, { status: "rejected_no_stock", detail: "sin lote" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "synced_incident");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, T1);
  }
});

// S25/S11 (T28): una venta vendida en negativo sigue exigiendo conteo fisico
// despues de sincronizarse. El backend confirma `Completed` (no expone la senal de
// negativo auditado), asi que el incidente se deriva de `negative_stock` persistido
// y el conteo no puede evaporarse cuando `markSynced` limpia los movimientos.
test("una venta negativa confirmada applied queda en incidente y el conteo sobrevive al sync (S25, S11)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-negativo-conteo");
  upsertProducts(driver, [producto("prod-1", "L1", 0)]);
  const item = ventaConOutboxNegativa(driver);

  applyConfirmOutcome(driver, item, { status: "applied" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "synced_incident");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, T1, "el movimiento ya viajo al backend");
  }
  assert.equal(countUncountedNegatives(driver), 1, "el lote negativo sigue sin contar");

  markLotCounted(driver, "prod-1", "L1", T1);
  assert.equal(countUncountedNegatives(driver), 0, "solo el conteo fisico lo libera");
});

test("applied con negativeStock del backend deja synced_incident aunque la bandera local falte", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-negativo-backend");
  upsertProducts(driver, [producto("prod-1", "L1", 10)]);
  const item = ventaConOutbox(driver);

  applyConfirmOutcome(driver, item, { status: "applied", negativeStock: true }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "synced_incident");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, T1);
  }
});

// §7.4: un conflicto no lo aplica el backend, asi que el movimiento local NO se
// puede marcar: el stock sigue descontado hasta que una persona resuelva.
test("conflict deja la venta conflict y NO marca el stock (§7.4)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-conflicto");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  const item = ventaConOutbox(driver);

  applyConfirmOutcome(driver, item, { status: "conflict", detail: "producto desactivado" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "conflict");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, null);
  }
  assert.equal(effectiveStock(driver, "prod-1", "L1"), 8);
});

// §7.3: `pending` no es un resultado final. No se clasifica, no se toca la orden y
// el stock sigue como estaba (la fila del outbox la reintenta el motor).
test("pending no toca la orden ni el stock (§7.3)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-pendiente");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  const item = ventaConOutbox(driver);

  applyConfirmOutcome(driver, item, { status: "pending", detail: "pipeline en curso" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, null);
  }
});

// El arqueo y la transaccion no son ordenes: confirmarlos no puede mover el estado
// de una venta ni marcar stock por su cuenta.
test("una fila que no es order.created no toca la orden", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-no-orden");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  ventaConOutbox(driver);

  const arqueo = enqueue(driver, {
    kind: "arqueo",
    entityId: "ses-1",
    payload: { sesion_caja_id: "ses-1" },
    idempotencyKey: "ses-1",
    now: T0,
  });

  applyConfirmOutcome(driver, arqueo, { status: "applied" }, T1);

  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");
  for (const fila of movimientos(driver)) {
    assert.equal(fila.syncedAt, null);
  }
});

/* ------------------------------------------------------------------ */
/* El wrapper dentro del ciclo real                                    */
/* ------------------------------------------------------------------ */

// El wrapper no reemplaza al motor: lo envuelve. Con un ciclo real, el resultado
// sigue siendo el del motor (`applied` cierra la fila) y ademas la orden queda
// `synced`.
test("el wrapper aplica el resultado real y deja la fila done (aplicado)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-ciclo-ok");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  const item = ventaConOutbox(driver);
  const { transport } = transporteFalso();

  const summary = await runSyncCycle(driver, wrapTransportWithEffects(transport, driver), { now: T0 });

  assert.deepEqual(summary, {
    processed: 1,
    done: 1,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  });
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "synced");
  assert.equal(
    driver.get("SELECT count(*) AS total FROM stock_movement_local WHERE synced_at IS NULL").total,
    0,
  );
  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [item.seq]).state, "done");
});

// §7.4/C2: el conflicto sigue cortando el ciclo con `conflict`. El wrapper no
// puede transformar ese corte en otra cosa: el turno no se cierra hasta que una
// persona resuelva.
test("el wrapper no cambia el corte por conflicto (§7.4, C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-ciclo-conflicto");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  ventaConOutbox(driver);
  const { transport } = transporteFalso({
    confirm: () => ({ status: "conflict", detail: "producto desactivado en el server" }),
  });

  const summary = await runSyncCycle(driver, wrapTransportWithEffects(transport, driver), { now: T0 });

  assert.equal(summary.stoppedBy, "conflict");
  assert.equal(summary.conflicts, 1);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "conflict");
});

// A6: sin red el ciclo corta con `network` y no se aplico nada. La orden queda
// como estaba para el proximo intento.
test("el wrapper no cambia el corte por red (A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-ciclo-red");
  upsertProducts(driver, [producto("prod-1", "L1", 10), producto("prod-2", "L2", 5)]);
  ventaConOutbox(driver);
  const { transport } = transporteFalso({
    push: () => ({ ok: false, errorKind: "network", message: "ECONNREFUSED" }),
  });

  const summary = await runSyncCycle(driver, wrapTransportWithEffects(transport, driver), { now: T0 });

  assert.equal(summary.stoppedBy, "network");
  assert.equal(summary.retried, 1);
  assert.equal(getLocalOrder(driver, "ORD-0001").status, "pending");
});

// S1/F1/S21: el cierre confirmado tiene que cerrar el lease local. Si no, el
// turno queda "abierto" para siempre: el portero de actualizacion difiere el
// update y /sesiones/activa offline devuelve una sesion cerrada como abierta.
test("un cierre confirmado cierra el lease local y libera el portero de update", async (t) => {
  const driver = await openBaseDePrueba(t, "apply-cierre-lease");

  saveLease(driver, {
    sesionCajaId: "SES-1",
    cajaId: "CAJA-1",
    agentId: "AGT-1",
    pharmacyId: "F-1",
    terminalId: "TERM-1",
    serieFiscal: null,
    openedAt: "2026-01-01T09:00:00.000Z",
    expiresAt: "2026-01-01T21:00:00.000Z",
    maxOfflineHours: 12,
    signature: "ed25519:firma",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: "2026-01-01T09:00:00.000Z",
    highestTimeSeen: "2026-01-01T09:00:00.000Z",
    clockChecks: 0,
  });

  const item = enqueue(driver, {
    kind: "cierre",
    entityId: "SES-1",
    payload: { sesion_caja_id: "SES-1" },
    idempotencyKey: "cierre:SES-1",
    now: T0,
  });

  assert.equal(readUpdateGate(driver).allowed, false, "con turno abierto el update se difiere");

  applyConfirmOutcome(driver, item, { status: "applied" }, T1);
  driver.run("UPDATE outbox SET state = 'done' WHERE seq = ?", [item.seq]);

  const lease = loadLease(driver, "SES-1");
  assert.equal(lease.status, "closed");
  assert.equal(isLeaseUsable(lease, T1), false);
  assert.equal(readUpdateGate(driver).allowed, true);
});

