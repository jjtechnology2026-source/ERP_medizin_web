import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "../repos/testing.mjs";
import {
  claim,
  enqueue,
  markDone,
  markFailed,
  nextRunnable,
} from "./engine.ts";

const T0 = "2026-01-01T10:00:00.000Z";
const S02 = "2026-01-01T10:00:00.200Z";
const T2 = "2026-01-01T10:00:02.000Z";

function fila(kind, id, overrides = {}) {
  return {
    kind,
    entityId: id,
    payload: { id },
    idempotencyKey: id,
    now: T0,
    ...overrides,
  };
}

// §7.1: ventas -> transacciones -> arqueo -> Z -> cierre. Una venta que quedo en
// backoff no puede ser adelantada por el arqueo, el Z ni el cierre, aunque otra
// venta posterior si pueda correr mientras tanto.
test("arqueo/Z/cierre/transaccion no adelantan una venta pendiente anterior (S1, S24)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-terminal-order");

  const venta1 = enqueue(driver, fila("order.created", "ORD-1"));
  const venta2 = enqueue(driver, fila("order.created", "ORD-2"));
  const transaccion = enqueue(driver, fila("transaccion", "TRX-1", { idempotencyKey: "trx:1" }));
  const arqueo = enqueue(driver, fila("arqueo", "arqueo:SES-1", { idempotencyKey: "arqueo:SES-1" }));
  const z = enqueue(driver, fila("z.report", "z:1", { idempotencyKey: "z:1" }));
  const cierre = enqueue(driver, fila("cierre", "cierre:SES-1", { idempotencyKey: "cierre:SES-1" }));

  // La venta 1 falla con 503 y entra en backoff.
  assert.equal(claim(driver, venta1.seq, T0), true);
  markFailed(driver, venta1.seq, "servidor: HTTP 503", T0);

  // La venta 2 (independiente) si puede salir; las terminales no.
  // Dentro del backoff de la venta 1 (aun no vencido en S02).
  const siguiente = nextRunnable(driver, S02);
  assert.equal(siguiente.seq, venta2.seq);

  assert.equal(claim(driver, venta2.seq, S02), true);
  markDone(driver, venta2.seq);

  // Con la venta 1 todavia en failed/backoff, ninguna terminal es candidata.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(nextRunnable(driver, S02), null, `no debe salir una terminal con ORD-1 pendiente (intento ${i})`);
  }

  // Vencido el backoff, la venta 1 vuelve a ser candidata y las terminales
  // siguen bloqueadas hasta que quede done.
  const reintento = nextRunnable(driver, T2);
  assert.equal(reintento.seq, venta1.seq);
  assert.equal(claim(driver, venta1.seq, T2), true);
  assert.equal(nextRunnable(driver, T2), null);
  markDone(driver, venta1.seq);

  const trx = nextRunnable(driver, T2);
  assert.equal(trx.seq, transaccion.seq);
  assert.equal(claim(driver, trx.seq, T2), true);
  markDone(driver, trx.seq);

  const arq = nextRunnable(driver, T2);
  assert.equal(arq.seq, arqueo.seq);
  assert.equal(claim(driver, arq.seq, T2), true);
  markDone(driver, arq.seq);

  const zRow = nextRunnable(driver, T2);
  assert.equal(zRow.seq, z.seq);
  assert.equal(claim(driver, zRow.seq, T2), true);
  markDone(driver, zRow.seq);

  const cierreRow = nextRunnable(driver, T2);
  assert.equal(cierreRow.seq, cierre.seq);
});
