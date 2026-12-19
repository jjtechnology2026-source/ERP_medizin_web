import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { upsertProducts } from "../lib/repos/catalog.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { enqueue, nextRunnable } from "../lib/outbox/engine.ts";
import { applyConfirmOutcome } from "../lib/sync/apply.ts";
import { openField } from "../lib/db/field-crypto.ts";
import { runSyncCycle } from "../lib/sync/engine.ts";
import { wrapTransportWithEffects } from "../lib/sync/apply.ts";
import {
  CIERRE_PENDIENTE_CODE,
  CIERRE_PENDIENTE_MESSAGE,
  clearPendingClose,
  loadPendingClose,
  markClosePending,
} from "../lib/repos/cierre-pendiente.ts";
import {
  closeSendUnconfirmed,
  closeSessionIdFrom,
  registerPendingClose,
} from "./close-pending.ts";
import { isClosePath } from "../lib/gate.ts";
import { handleOfflineRequest } from "./dispatch.ts";
import { readTraySnapshot } from "./status.ts";

// Caso C2 de `odd/tasks/pos-offline-desktop.md`: cuando el cierre se inicia y su
// envio no confirma, el turno local queda en CIERRE_PENDIENTE. No se vende mas
// (mensaje explicito), el loop de sincronizacion sigue reintentando el cierre y
// la cola, y el estado se expone en el snapshot y en la UI de cierre.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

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

function pedido(driver, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    path: "/admin/Orders/insertorder",
    params: { sesion_caja_id: "ses-1" },
    body: [modeloOrden()],
    ...overrides,
  };
}

test("el estado CIERRE_PENDIENTE se guarda y se limpia en la base local (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-estado");

  assert.equal(loadPendingClose(driver), null);

  const pendiente = markClosePending(driver, {
    sesionCajaId: "ses-1",
    at: NOW,
    lastError: "timeout",
  });

  assert.deepEqual(pendiente, {
    sesionCajaId: "ses-1",
    startedAt: NOW,
    lastError: "timeout",
  });
  assert.deepEqual(loadPendingClose(driver), pendiente);

  clearPendingClose(driver);

  assert.equal(loadPendingClose(driver), null);
});

test("un cierre no confirmado encola la operacion cierre detras de la cola (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-encola");

  // Una venta todavia en la cola: el cierre tiene que ir despues.
  const venta = enqueue(driver, {
    kind: "order.created",
    entityId: "ORD-1",
    idempotencyKey: "ORD-1",
    payload: { order: { id: "ORD-1" } },
    now: NOW,
  });

  const registro = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: { caja_id: "caja-1", conteo_fisico: { ves: 100 } },
    at: NOW,
    lastError: "sin red",
  });

  assert.equal(registro.item.kind, "cierre");
  assert.equal(registro.item.idempotencyKey, "cierre:ses-1");
  assert.equal(registro.item.dependsOn, venta.seq);
  assert.equal(registro.item.state, "pending");
  assert.deepEqual(loadPendingClose(driver)?.sesionCajaId, "ses-1");

  // Reintentar el registro no duplica la fila del cierre.
  const segundo = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: { caja_id: "caja-1", conteo_fisico: { ves: 100 } },
    at: "2026-01-01T10:00:05.000Z",
    lastError: "sin red",
  });
  assert.equal(segundo.item.seq, registro.item.seq);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'cierre'").total, 1);
});

test("en CIERRE_PENDIENTE la venta se rechaza con mensaje explicito y nada guardado (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-no-vende");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  markClosePending(driver, { sesionCajaId: "ses-1", at: NOW, lastError: "sin red" });

  const res = await handleOfflineRequest(pedido(driver));

  assert.equal(res.status, 409);
  assert.deepEqual(res.body, {
    success: false,
    offline: true,
    code: CIERRE_PENDIENTE_CODE,
    message: CIERRE_PENDIENTE_MESSAGE,
  });
  assert.match(res.body.message, /turno pendiente de cierre/i);
  assert.match(res.body.message, /solo sincroniza y reintenta/i);

  assert.equal(driver.get("SELECT count(*) AS total FROM order_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM stock_movement_local").total, 0);
  assert.equal(driver.get("SELECT count(*) AS total FROM cash_movement_local").total, 0);
});

test("el snapshot local expone el turno pendiente de cierre (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-snapshot");

  assert.equal(readTraySnapshot(driver).closePending, null);

  markClosePending(driver, { sesionCajaId: "ses-1", at: NOW, lastError: "timeout" });

  const snapshot = readTraySnapshot(driver);
  assert.deepEqual(snapshot.closePending, {
    sesionCajaId: "ses-1",
    startedAt: NOW,
    lastError: "timeout",
  });
});

test("el ciclo de sync reintenta el cierre y al confirmarlo sale de CIERRE_PENDIENTE (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-sync");

  registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: { caja_id: "caja-1", conteo_fisico: { ves: 100 } },
    at: NOW,
    lastError: "sin red",
  });

  const pushed = [];
  let online = false;

  const transporte = {
    async push(item) {
      pushed.push(item.kind);
      if (!online) return { ok: false, errorKind: "network", message: "sin red" };
      return { ok: true, status: 200, response: { ok: true } };
    },
    async confirm(item, push) {
      if (!push.ok) return { status: "pending", detail: push.message };
      return { status: "applied" };
    },
  };

  const envuelto = wrapTransportWithEffects(transporte, driver);

  // Sin red: el cierre queda en la cola para el proximo reintento.
  const primero = await runSyncCycle(driver, envuelto, { now: NOW });
  assert.equal(primero.stoppedBy, "network");
  assert.deepEqual(pushed, ["cierre"]);
  assert.equal(loadPendingClose(driver)?.sesionCajaId, "ses-1");

  const fila = nextRunnable(driver, "2026-01-01T10:05:00.000Z");
  assert.equal(fila?.kind, "cierre");

  // Vuelve la red: el cierre se reintenta solo y al confirmarse se limpia el estado.
  online = true;
  const despues = await runSyncCycle(driver, envuelto, { now: "2026-01-01T10:05:00.000Z" });

  assert.equal(despues.stoppedBy, "empty");
  assert.equal(despues.done, 1);
  assert.equal(loadPendingClose(driver), null);
  assert.equal(readTraySnapshot(driver).closePending, null);
});

test("un cierre confirmado como conflicto mantiene el turno pendiente de cierre (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-conflicto");
  const { item } = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: {},
    at: NOW,
    lastError: "sin red",
  });

  applyConfirmOutcome(driver, item, { status: "conflict", detail: "rechazado" }, NOW);

  assert.equal(loadPendingClose(driver)?.sesionCajaId, "ses-1");
});

test("la confirmacion del cierre limpia CIERRE_PENDIENTE (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-apply");
  const { item } = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: {},
    at: NOW,
    lastError: "sin red",
  });

  applyConfirmOutcome(driver, item, { status: "applied" }, NOW);

  assert.equal(loadPendingClose(driver), null);
});

test("la ruta reconoce el cierre y las respuestas no confirmadas (C2)", () => {
  assert.equal(isClosePath("/admin/sesiones/cierre"), true);
  assert.equal(isClosePath("/admin/Sesiones/Cierre?x=1"), true);
  assert.equal(isClosePath("/admin/sesiones/apertura"), false);

  assert.equal(closeSendUnconfirmed({ ok: false, reason: "network", message: "sin red" }), true);
  assert.equal(closeSendUnconfirmed({ ok: false, reason: "timeout", message: "timeout" }), true);
  assert.equal(closeSendUnconfirmed({ ok: true, status: 503, body: {} }), true);
  assert.equal(closeSendUnconfirmed({ ok: true, status: 200, body: {} }), false);
  assert.equal(closeSendUnconfirmed({ ok: true, status: 409, body: {} }), false);
});

test("el turno del cierre sale del body o del lease abierto (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-sesion");

  assert.equal(closeSessionIdFrom({ sesion_caja_id: "ses-body" }, driver), "ses-body");
  assert.equal(closeSessionIdFrom({ sesionCajaId: "ses-camel" }, driver), "ses-camel");
  assert.equal(closeSessionIdFrom({ caja_id: "caja-1" }, driver), null);
});

test("la ruta /api/offline registra CIERRE_PENDIENTE cuando el cierre no confirma (C2)", () => {
  const ruta = leer("../../../app/api/offline/route.ts");

  assert.match(ruta, /isClosePath/);
  assert.match(ruta, /registerPendingClose/);
  assert.match(ruta, /closeSendUnconfirmed/);
});

test("la UI de cierre muestra el estado CIERRE_PENDIENTE (C2)", () => {
  const gate = leer("../components/OfflineCloseGate.tsx");

  assert.match(gate, /closePending/);
  assert.match(gate, /CIERRE_PENDIENTE_MESSAGE|pendiente de cierre/i);
});

// S1/C2: si el cierre encolado termina en conflict, un reintento explicito del
// cierre (otro POST que no confirma) tiene que rearmar la misma fila en vez de
// dejar CIERRE_PENDIENTE trabado para siempre.
test("reintentar el cierre rearma la fila cierre que quedo en conflict (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "c2-rearmar-conflict");
  const { item } = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: { caja_id: "caja-1" },
    at: NOW,
    lastError: "409 sesion ya cerrada",
  });

  driver.run("UPDATE outbox SET state = 'conflict', last_error = '409 sesion ya cerrada' WHERE seq = ?", [item.seq]);

  const reintento = registerPendingClose(driver, {
    sesionCajaId: "ses-1",
    payload: { caja_id: "caja-1", conteo_fisico: { ves: 100 } },
    at: "2026-01-01T10:05:00.000Z",
    lastError: "timeout",
  });

  assert.equal(reintento.item.seq, item.seq);
  assert.equal(reintento.item.state, "pending");
  assert.equal(reintento.item.attempts, 0);
  assert.equal(reintento.item.nextAttemptAt, null);
  assert.equal(
    driver.get("SELECT count(*) AS total FROM outbox WHERE idempotency_key = 'cierre:ses-1'").total,
    1,
  );

  const fila = nextRunnable(driver, "2026-01-01T10:06:00.000Z");
  assert.equal(fila?.kind, "cierre");
  assert.equal(JSON.parse(openField(driver, driver.get("SELECT payload_json AS p FROM outbox WHERE seq = ?", [item.seq]).p)).conteo_fisico.ves, 100);
});


// S1/C2/S4: un 408 o 429 al enviar el cierre tampoco confirma la operacion: el
// turno entra en CIERRE_PENDIENTE igual que con un 5xx o caida de red.
test("un 408 o 429 al cerrar deja el cierre pendiente (C2, S4)", () => {
  assert.equal(closeSendUnconfirmed({ ok: true, status: 408, body: {} }), true);
  assert.equal(closeSendUnconfirmed({ ok: true, status: 429, body: {} }), true);
});

