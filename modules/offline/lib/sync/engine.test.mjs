import test from "node:test";
import assert from "node:assert/strict";

import { claim, enqueue, markFailed } from "../outbox/engine.ts";
import { enqueueZReport } from "../repos/z-pending.ts";
import { listRecentSyncLog } from "../repos/sync-log.ts";
import { runSyncCycle } from "./engine.ts";
import { encolarVenta, filaOutbox, openBaseDePrueba, transporteFalso } from "./testing.mjs";

// Motor de sincronizacion push + confirmacion del estado real (S2, S11 / casos A6,
// A8, C2, C9, D9, E2, E5 de `odd/tasks/pos-offline-desktop.md`).
//
// Lo que se prueba aqui es la REGLA de §7.3: un `ok` del push no sincroniza nada.
// La fila se cierra con el estado real que devuelve `confirm`, y los cortes
// (red caida, conflicto) no queman los intentos de lo que viene detras.

const T0 = "2026-01-01T10:00:00.000Z";

/* ------------------------------------------------------------------ */
/* §7.3: el push no basta, manda el confirm                            */
/* ------------------------------------------------------------------ */

// §7.3/A6: el pipeline del backend responde 200 aunque el descuento falle despues.
// Por eso la fila queda `done` solo cuando el confirm dice el estado real.
test("una venta queda done solo cuando el confirm trae el estado real (§7.3, A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-aplicado");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport, pushes, confirms } = transporteFalso();

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 1,
    done: 1,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  });

  // El transporte ve la fila ya reclamada (en vuelo) y recibe el push antes de
  // confirmar: son dos fases, no una.
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].seq, item.seq);
  assert.equal(pushes[0].state, "syncing");
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].item.seq, item.seq);
  assert.equal(confirms[0].push.ok, true);
  assert.equal(confirms[0].push.status, 200);

  assert.equal(filaOutbox(driver, item.seq).state, "done");
});

// A6/§7.3: push con 200 y confirm `pending` NO es una venta sincronizada. La fila
// vuelve a la cola con backoff y no se marca `done` nunca.
test("un push con 200 y confirm pendiente no marca done (§7.3, A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-pendiente");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport, pushes } = transporteFalso({
    confirm: () => ({ status: "pending", detail: "pipeline en curso" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(pushes.length, 1);
  assert.deepEqual(summary, {
    processed: 1,
    done: 0,
    incidents: 0,
    conflicts: 0,
    retried: 1,
    // La fila quedo programada para reintento: la cola NO esta vacia.
    stoppedBy: "not-due",
  });

  const row = filaOutbox(driver, item.seq);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 1);
  assert.notEqual(row.nextAttemptAt, null);
  assert.match(row.lastError, /pendiente|en curso/i);
});

// S11/E2: el servidor se quedo sin stock. La venta se aplica igual (negativo
// auditado), cuenta como incidente y NO como conflicto: la plata ya esta en el
// cajon y ocultarlo es peor.
test("rejected_no_stock cierra la fila como incidente, no como conflicto (S11, E2)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-incidente");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport } = transporteFalso({
    confirm: () => ({ status: "rejected_no_stock", detail: "stock 0 en el servidor" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 1,
    done: 1,
    incidents: 1,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  });
  assert.equal(filaOutbox(driver, item.seq).state, "done");
});

// §7.4/C2: un conflicto de confirmacion necesita una persona. La fila sale de la
// cola automatica y el ciclo se corta: el cierre del turno no puede seguir de largo
// como si nada.
test("un confirm en conflicto marca la fila y corta el ciclo (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-confirmo-conflicto");
  const primera = encolarVenta(driver, "ORD-0001");
  const segunda = encolarVenta(driver, "ORD-0002");
  const { transport, confirms } = transporteFalso({
    confirm: () => ({ status: "conflict", detail: "producto desactivado en el servidor" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 1,
    done: 0,
    incidents: 0,
    conflicts: 1,
    retried: 0,
    stoppedBy: "conflict",
  });
  assert.equal(confirms.length, 1);

  const row = filaOutbox(driver, primera.seq);
  assert.equal(row.state, "conflict");
  assert.match(row.lastError, /desactivado/);

  // La de atras no se toca: se sincroniza cuando el humano resuelva.
  assert.equal(filaOutbox(driver, segunda.seq).state, "pending");
  assert.equal(filaOutbox(driver, segunda.seq).attempts, 0);
});

/* ------------------------------------------------------------------ */
/* Fallos del push: red, rechazo definitivo y reintento               */
/* ------------------------------------------------------------------ */

// A6: se cayo la red otra vez. Se reintenta esa fila con backoff y se CORTA el
// ciclo: no tiene sentido quemar intentos de la cola entera contra un backend
// inalcanzable.
test("un fallo de red reintenta la fila y corta el ciclo (A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-red");
  const primera = encolarVenta(driver, "ORD-0001");
  const segunda = encolarVenta(driver, "ORD-0002");
  const tercera = encolarVenta(driver, "ORD-0003");
  const { transport, pushes, confirms } = transporteFalso({
    push: () => ({ ok: false, errorKind: "network", message: "getaddrinfo ENOTFOUND backend" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 1,
    done: 0,
    incidents: 0,
    conflicts: 0,
    retried: 1,
    stoppedBy: "network",
  });

  assert.equal(pushes.length, 1);
  assert.equal(confirms.length, 0, "sin push no hay confirm que pedir");

  const row = filaOutbox(driver, primera.seq);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 1);
  assert.match(row.lastError, /ENOTFOUND/);

  // Las de atras quedan intactas, sin intentos: el proximo ciclo las toma enteras.
  for (const item of [segunda, tercera]) {
    assert.equal(filaOutbox(driver, item.seq).state, "pending");
    assert.equal(filaOutbox(driver, item.seq).attempts, 0);
  }
});

// C2/§7.4: 400/403/409 son rechazos definitivos. Reintentarlos no arregla nada:
// van a la bandeja y el ciclo se corta, porque un conflicto bloquea el cierre.
test("un rechazo no reintentable marca conflicto y corta el ciclo (C2)", async (t) => {
  for (const status of [400, 403, 409]) {
    const driver = await openBaseDePrueba(t, `sync-rechazo-${status}`);
    const primera = encolarVenta(driver, "ORD-0001");
    const segunda = encolarVenta(driver, "ORD-0002");
    const { transport, pushes } = transporteFalso({
      push: () => ({ ok: false, status, message: `HTTP ${status}` }),
    });

    const summary = await runSyncCycle(driver, transport, { now: T0 });

    assert.deepEqual(
      summary,
      {
        processed: 1,
        done: 0,
        incidents: 0,
        conflicts: 1,
        retried: 0,
        stoppedBy: "conflict",
      },
      `status ${status}`,
    );
    assert.equal(pushes.length, 1);
    assert.equal(filaOutbox(driver, primera.seq).state, "conflict");
    assert.equal(filaOutbox(driver, segunda.seq).state, "pending");
  }
});

// §7.1/A8: 408, 429 y 5xx son fallos transitorios. La fila se reintenta con
// backoff y el ciclo SIGUE con la siguiente: una venta no puede frenar a las demas
// por un 503 pasajero. El ciclo termina en `not-due` porque la fila fallida sigue
// encolada, esperando su reintento.
test("408, 429 y 5xx reintentan la fila y siguen con la siguiente (§7.1, A8)", async (t) => {
  for (const status of [408, 429, 500, 502, 503]) {
    const driver = await openBaseDePrueba(t, `sync-transitorio-${status}`);
    const primera = encolarVenta(driver, "ORD-0001");
    const segunda = encolarVenta(driver, "ORD-0002");
    const { transport, pushes } = transporteFalso({
      push: (item) =>
        item.entityId === "ORD-0001"
          ? { ok: false, status, message: `HTTP ${status}` }
          : { ok: true, status: 200, response: { id: item.entityId } },
    });

    const summary = await runSyncCycle(driver, transport, { now: T0 });

    assert.deepEqual(
      summary,
      {
        processed: 2,
        done: 1,
        incidents: 0,
        conflicts: 0,
        retried: 1,
        stoppedBy: "not-due",
      },
      `status ${status}`,
    );
    assert.equal(pushes.length, 2);
    assert.equal(filaOutbox(driver, primera.seq).state, "failed");
    assert.equal(filaOutbox(driver, primera.seq).attempts, 1);
    assert.equal(filaOutbox(driver, segunda.seq).state, "done");
  }
});

// A8: el transporte puede marcar `server` sin traer un status. Sigue siendo
// transitorio: backoff y adelante.
test("errorKind server reintenta sin cortar el ciclo (A8)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-servidor");
  const primera = encolarVenta(driver, "ORD-0001");
  const segunda = encolarVenta(driver, "ORD-0002");
  const { transport } = transporteFalso({
    push: (item) =>
      item.entityId === "ORD-0001"
        ? { ok: false, errorKind: "server", message: "backend caido" }
        : { ok: true, status: 200, response: { id: item.entityId } },
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.retried, 1);
  assert.equal(summary.done, 1);
  assert.equal(summary.stoppedBy, "not-due");
  assert.equal(filaOutbox(driver, primera.seq).state, "failed");
  assert.equal(filaOutbox(driver, segunda.seq).state, "done");
});

// Un rechazo de negocio sin status (el backend dice "no") tampoco se reintenta:
// va a la bandeja y corta el ciclo, igual que un 409.
test("errorKind rejected se trata como conflicto que necesita a una persona (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-rechazado");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport } = transporteFalso({
    push: () => ({ ok: false, errorKind: "rejected", message: "cliente sin credito" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.conflicts, 1);
  assert.equal(summary.retried, 0);
  assert.equal(summary.stoppedBy, "conflict");
  assert.equal(filaOutbox(driver, item.seq).state, "conflict");
});

/* ------------------------------------------------------------------ */
/* Rearme y alcance del ciclo                                          */
/* ------------------------------------------------------------------ */

// B3/B4/B6: el ciclo arranca rearmando lo que quedo en `syncing` por un corte, un
// kill o un reinicio. Esas filas se vuelven a enviar en el mismo ciclo.
test("el ciclo rearma las filas colgadas en syncing antes de enviar (B3, B4)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-rearme");
  const primera = encolarVenta(driver, "ORD-0001");
  const segunda = encolarVenta(driver, "ORD-0002");

  // Como si el proceso hubiera muerto a mitad de envio de la primera.
  assert.equal(claim(driver, primera.seq, T0), true);

  const { transport, pushes } = transporteFalso();
  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.processed, 2);
  assert.equal(summary.done, 2);
  assert.equal(summary.stoppedBy, "empty");
  assert.deepEqual(
    pushes.map((item) => item.entityId),
    ["ORD-0001", "ORD-0002"],
  );
  assert.equal(filaOutbox(driver, primera.seq).state, "done");
  assert.equal(filaOutbox(driver, segunda.seq).state, "done");
});

// §7.1: FIFO estricto por `seq`. Nada se paraleliza ni se reordena por estado.
test("el ciclo respeta el orden FIFO de la cola (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-fifo");
  for (const id of ["ORD-0001", "ORD-0002", "ORD-0003"]) {
    encolarVenta(driver, id);
  }

  const { transport, pushes } = transporteFalso();
  await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(
    pushes.map((item) => item.entityId),
    ["ORD-0001", "ORD-0002", "ORD-0003"],
  );
});

// §7.1: un lote maximo configurable, y 25 por defecto. Lo que queda se envia en el
// ciclo siguiente con el mismo orden.
test("el ciclo procesa como maximo maxItems (25 por defecto) (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-maximo");
  const items = [];
  for (let i = 1; i <= 26; i += 1) {
    items.push(encolarVenta(driver, `ORD-${String(i).padStart(4, "0")}`));
  }

  const { transport, pushes } = transporteFalso();
  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.processed, 25);
  assert.equal(summary.done, 25);
  assert.equal(summary.stoppedBy, "max");
  assert.equal(pushes.length, 25);
  // La ultima de la cola sigue esperando, sin intentos quemados.
  const ultima = filaOutbox(driver, items[25].seq);
  assert.equal(ultima.state, "pending");
  assert.equal(ultima.attempts, 0);
});

test("maxItems acota el ciclo a lo que pida la terminal (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-maximo-explicito");
  encolarVenta(driver, "ORD-0001");
  encolarVenta(driver, "ORD-0002");
  const tercera = encolarVenta(driver, "ORD-0003");

  const { transport, pushes } = transporteFalso();
  const summary = await runSyncCycle(driver, transport, { now: T0, maxItems: 2 });

  assert.equal(summary.processed, 2);
  assert.equal(summary.stoppedBy, "max");
  assert.equal(pushes.length, 2);
  assert.equal(filaOutbox(driver, tercera.seq).state, "pending");
});

// Sin nada que enviar el ciclo es un no-op: ni red, ni bitacora, ni intentos.
test("una cola vacia no envia nada y lo reporta (empty)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-vacia");
  const { transport, pushes, confirms } = transporteFalso();

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 0,
    done: 0,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  });
  assert.equal(pushes.length, 0);
  assert.equal(confirms.length, 0);
  assert.equal(listRecentSyncLog(driver, 10).length, 0);
});

// §7.1: hay trabajo encolado pero en backoff. No es "vacio": es "todavia no toca",
// y la UI no debe decir que no hay pendientes.
test("una cola en backoff se reporta como not-due, no como vacia (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-no-toca");
  const item = encolarVenta(driver, "ORD-0001");

  claim(driver, item.seq, T0);
  markFailed(driver, item.seq, "timeout del backend", T0);

  const { transport, pushes } = transporteFalso();
  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(summary, {
    processed: 0,
    done: 0,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "not-due",
  });
  assert.equal(pushes.length, 0);
});

/* ------------------------------------------------------------------ */
/* El motor nunca lanza por culpa del transporte                       */
/* ------------------------------------------------------------------ */

// Un transporte que explota (fetch roto, JSON imposible, bug del adaptador) sigue
// siendo un fallo de sincronizacion, no una excepcion que tumbe el turno.
test("un push que lanza se reporta como fallo de red y no propaga la excepcion (A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-push-lanza");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport, confirms } = transporteFalso({
    push: () => {
      throw new Error("fetch reventado");
    },
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.retried, 1);
  assert.equal(summary.done, 0);
  assert.equal(summary.stoppedBy, "network");
  assert.equal(confirms.length, 0);

  const row = filaOutbox(driver, item.seq);
  assert.equal(row.state, "failed");
  assert.match(row.lastError, /fetch reventado/);
});

// Igual con el confirm: no sabemos el estado real, la operacion es idempotente, se
// reintenta despues y NUNCA se marca done a ciegas.
test("un confirm que lanza reintenta la fila y no la marca done (§7.3)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-confirm-lanza");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport } = transporteFalso({
    confirm: () => {
      throw new Error("conexion cortada a mitad del confirm");
    },
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.retried, 1);
  assert.equal(summary.done, 0);
  assert.equal(summary.stoppedBy, "network");

  const row = filaOutbox(driver, item.seq);
  assert.equal(row.state, "failed");
  assert.match(row.lastError, /conexion cortada/);
});

/* ------------------------------------------------------------------ */
/* Bitacora del turno                                                  */
/* ------------------------------------------------------------------ */

// §7.1: el cajero y el soporte necesitan ver que se intento. Cada fase deja su
// fila en la bitacora, que sobrevive a cerrar y abrir la app.
test("cada fase del ciclo deja su traza en la bitacora de sincronizacion (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-bitacora");

  encolarVenta(driver, "ORD-0001");
  const { transport } = transporteFalso();
  await runSyncCycle(driver, transport, { now: T0 });

  const entradas = listRecentSyncLog(driver, 10);
  assert.deepEqual(
    entradas.map((entrada) => `${entrada.phase}:${entrada.kind}:${entrada.outcome}`).sort(),
    ["confirm:order.created:applied", "push:order.created:ok"],
  );
});

/* ------------------------------------------------------------------ */
/* Contrato de entrada                                                 */
/* ------------------------------------------------------------------ */

test("el ciclo rechaza una hora ilegible y un maxItems invalido (§7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-contrato");
  const { transport } = transporteFalso();

  await assert.rejects(() => runSyncCycle(driver, transport, { now: "ayer" }), /fecha invalida/i);
  await assert.rejects(() => runSyncCycle(driver, transport, { now: T0, maxItems: 0 }), /maxItems/i);
  await assert.rejects(() => runSyncCycle(driver, transport, { now: T0, maxItems: 1.5 }), /maxItems/i);
});

// T27/S15: el ciclo respeta el orden de §7.1: primero las ventas, despues el Z
// (captura + registro) y al final el cierre. Un Z sin sus ventas cerradas no viaja.
test("el ciclo sube ventas, después el Z y al final el cierre (T27, §7.1)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-orden-cierre");
  const venta = encolarVenta(driver, "ORD-0001");
  const z = enqueueZReport(
    driver,
    {
      modo: "pos80",
      farmaciaId: "farm-1",
      fecha: "2026-11-14",
      numeroZ: 7,
      lecturaMaquina: null,
      totales: { total: 100 },
      sesionCajaId: "ses-1",
      cajaId: "caja-1",
      agenteId: "agente-1",
    },
    { now: T0, dependsOn: venta.seq },
  );
  enqueue(driver, {
    kind: "cierre",
    entityId: "ses-1",
    payload: { sesion_caja_id: "ses-1" },
    idempotencyKey: "cierre:ses-1",
    dependsOn: z.seq,
    now: T0,
  });
  const { transport, pushes } = transporteFalso();

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.deepEqual(
    pushes.map((item) => item.kind),
    ["order.created", "z.report", "cierre"],
  );
  assert.deepEqual(summary, {
    processed: 3,
    done: 3,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  });
});

// El rechazo 4xx del backend tiene que dejar la orden local en conflicto: la
// bandeja y el cierre leen order_local.status, no el estado del outbox.
test("rechazo definitivo del push deja la orden local en conflicto", async (t2) => {
  const driver = await openBaseDePrueba(t2, "engine-rechazo-orden");
  const { createLocalOrder, getLocalOrder } = await import("../repos/orders.ts");
  createLocalOrder(driver, {
    id: "ORD-RECH",
    sesionCajaId: "ses-1",
    agentId: "agente-1",
    total: 617,
    currency: "USD",
    rate: "36.5",
    items: [{ productId: "prod-1", lote: "L1", qty: 1, price: 617, total: 617 }],
    payload: { id: "ORD-RECH" },
  });
  encolarVenta(driver, "ORD-RECH");
  const { transport } = transporteFalso({
    push: () => ({ ok: false, status: 409, errorKind: "rejected", message: "cliente duplicado" }),
  });
  const summary = await runSyncCycle(driver, transport, { now: T0 });
  assert.equal(summary.conflicts, 1);
  assert.equal(getLocalOrder(driver, "ORD-RECH").status, "conflict");
  assert.match(getLocalOrder(driver, "ORD-RECH").lastError ?? "", /rechazado/);
});
