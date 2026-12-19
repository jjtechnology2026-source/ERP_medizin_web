import test from "node:test";
import assert from "node:assert/strict";

import { LEGAL_EXITS, canOpenTray, formatAmount, formatLocalTime, permitsFromSession, toPendingRows } from "./pending-items.ts";

// Filas de la bandeja de pendientes (S2, S11 / casos C1, E2, H4 de
// `odd/tasks/pos-offline-desktop.md` y §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// El componente solo pinta: los montos, la hora, el estado y las salidas legales
// salen de aca, asi que la bandeja se prueba sin navegador.

const ITEM = { orderId: "ORD-1", total: 2_500, at: "2026-03-10T14:05:00.000Z", state: "pending" };

/* ------------------------------------------------------------------ */
/* Dinero y hora                                                       */
/* ------------------------------------------------------------------ */

// DINERO: la base local guarda enteros en unidades menores; un centimo inventado
// descuadra el arqueo.
test("el monto se muestra en unidades mayores sin perder centimos (S6)", () => {
  assert.equal(formatAmount(2_500), "$25.00");
  assert.equal(formatAmount(1_234), "$12.34");
  assert.equal(formatAmount(5), "$0.05");
  assert.equal(formatAmount(0), "$0.00");
  assert.equal(formatAmount(-150), "-$1.50");
  assert.equal(formatAmount(1_000, "VES"), "10.00 VES");
});

test("un monto que no es entero en unidades menores lanza (S6)", () => {
  for (const roto of [12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => formatAmount(roto), /total/);
  }
});

// La hora del pendiente es la de la venta local, sin segundos.
test("la hora del pendiente se muestra corta y una fecha rota no rompe la fila (S6)", () => {
  assert.match(formatLocalTime(ITEM.at), /^\d{2}:\d{2}$/);
  assert.equal(formatLocalTime("no-es-una-fecha"), "-");
  assert.equal(formatLocalTime(""), "-");
});

/* ------------------------------------------------------------------ */
/* Filas de la bandeja                                                 */
/* ------------------------------------------------------------------ */

// El orden es el de la cola (FIFO): lo primero que se guardo es lo primero que
// hay que resolver, y lo que bloquea el cierre.
test("las filas conservan el orden FIFO de la cola (§7.1)", () => {
  const filas = toPendingRows([
    ITEM,
    { ...ITEM, orderId: "ORD-2", total: 300, state: "conflict" },
  ]);

  assert.deepEqual(
    filas.map((fila) => fila.orderId),
    ["ORD-1", "ORD-2"],
  );
  assert.equal(filas[0].amount, "$25.00");
  assert.equal(filas[1].stateLabel, "Conflicto");
  assert.equal(filas[0].stateLabel, "Pendiente");
  assert.match(filas[0].time, /^\d{2}:\d{2}$/);
});

test("un estado desconocido en la cola no se inventa: queda pendiente (§7.4)", () => {
  const filas = toPendingRows([{ ...ITEM, state: "raro" }]);

  assert.equal(filas[0].state, "pending");
  assert.equal(filas[0].stateLabel, "Pendiente");
});

// S24/T27: una venta anulada con nota de credito se muestra como anulada y lleva
// refundRequested para que la bandeja no ofrezca ninguna salida legal.
test("la fila anulada conserva refundRequested y su etiqueta propia (S24)", () => {
  const filas = toPendingRows([
    {
      ...ITEM,
      state: "refunded",
      status: "refunded",
      refundRequested: true,
    },
  ]);

  assert.equal(filas[0].state, "refunded");
  assert.equal(filas[0].stateLabel, "Anulada");
  assert.equal(filas[0].refundRequested, true);
  assert.equal(filas[0].amount, "$25.00");
});

/* ------------------------------------------------------------------ */
/* Salidas legales (§6.3)                                              */
/* ------------------------------------------------------------------ */

// §6.3: las tres salidas legales existen con su etiqueta; la disponibilidad y
// el motivo de cada una viven en la matriz de `tray-exits.test.mjs`.
test("las tres salidas legales de §6.3 estan con su etiqueta (§6.3)", () => {
  assert.deepEqual(
    LEGAL_EXITS.map((salida) => salida.id),
    ["completar", "sustituir", "anular-devolucion"],
  );
  assert.equal(LEGAL_EXITS.length, 3);

  for (const salida of LEGAL_EXITS) {
    assert.equal(typeof salida.label, "string");
    assert.ok(salida.label.length > 3, `etiqueta demasiado corta: ${salida.id}`);
  }

  const anular = LEGAL_EXITS[2];
  assert.match(anular.label, /anular/i);
});

// T20: las filas llevan el estado real, el comprobante y las lineas para que la
// bandeja calcule la disponibilidad sin abrir SQLite.
test("las filas conservan estado, comprobante y lineas para las salidas legales (S16, S17)", () => {
  const filas = toPendingRows([
    {
      ...ITEM,
      state: "conflict",
      status: "conflict",
      fiscalNumeroControl: "001-001",
      fiscalSerie: "SER-1",
      lines: [{ productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 }],
    },
  ]);

  assert.equal(filas[0].orderStatus, "conflict");
  assert.equal(filas[0].fiscalNumeroControl, "001-001");
  assert.equal(filas[0].fiscalSerie, "SER-1");
  assert.deepEqual(filas[0].lines, [
    { productId: "prod-1", lote: "L1", qty: 2, price: 617, total: 1234 },
  ]);
});

/* ------------------------------------------------------------------ */
/* Permiso de la bandeja (H4)                                          */
/* ------------------------------------------------------------------ */

// H4/S27: un agente sin permiso no abre la bandeja. Solo el permiso de caja y el
// rol de supervisor resuelven conflictos; los permisos administrativos o
// contables NO alcanzan.
test("la bandeja exige permiso de caja o de supervisor: el vendedor no la abre (H4)", () => {
  assert.equal(canOpenTray(["accounting.cash"]), true);
  assert.equal(canOpenTray(["ACCOUNTING.CASH"]), true);
  assert.equal(canOpenTray([" accounting.cash "]), true);
  assert.equal(canOpenTray(["supervisor"]), true);
  assert.equal(canOpenTray(["SUPERVISOR"]), true);
  assert.equal(canOpenTray([" supervisor "]), true);

  // Los permisos administrativos y contables no son de quien resuelve caja.
  assert.equal(canOpenTray(["contable"]), false);
  assert.equal(canOpenTray(["admin"]), false);
  assert.equal(canOpenTray(["administrativo"]), false);
  assert.equal(canOpenTray(["admin", "administrativo", "contable"]), false);

  assert.equal(canOpenTray([]), false);
  assert.equal(canOpenTray(["vendedor"]), false);
  assert.equal(canOpenTray(["seniat"]), false);
  assert.equal(canOpenTray(null), false);
  assert.equal(canOpenTray(undefined), false);
  assert.equal(canOpenTray([42, null]), false);
});

// H4: la ruta lee los permisos del `token.user` de next-auth y los pasa al
// handler en la misma forma que espera `canOpenTray`. Un token raro no concede
// nada.
test("los permisos de la sesion salen del token en la forma que espera la bandeja (H4)", () => {
  assert.deepEqual(permitsFromSession({ id: "agente-1", permits: ["accounting.cash", "venta"] }), [
    "accounting.cash",
    "venta",
  ]);
  assert.equal(canOpenTray(permitsFromSession({ permits: ["accounting.cash"] })), true);

  assert.deepEqual(permitsFromSession({ id: "agente-1", permits: [] }), []);
  assert.equal(canOpenTray(permitsFromSession({ id: "agente-1", permits: [] })), false);
  assert.deepEqual(permitsFromSession({ id: "agente-1" }), []);
  assert.deepEqual(permitsFromSession({ permits: "accounting.cash" }), []);
  assert.deepEqual(permitsFromSession({ permits: [42, null, "supervisor"] }), ["supervisor"]);
  assert.equal(canOpenTray(permitsFromSession({ permits: ["admin"] })), false);
  assert.deepEqual(permitsFromSession(null), []);
  assert.deepEqual(permitsFromSession(undefined), []);
});
