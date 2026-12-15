import test from "node:test";
import assert from "node:assert/strict";

import {
  applyOfflineEvent,
  describeNotice,
  describePending,
  emptyOfflineStatus,
  mergeTraySnapshot,
  readOfflineTraySnapshot,
  registerOfflineTrayReader,
  resolveStatusView,
  syncResultEventFrom,
} from "./offline-status.ts";

// Estado de la UI offline (S2, S11 / casos A3, A4, E2, C1, G1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El indicador, el aviso de "guardada local" y la bandeja se alimentan del mismo
// estado, que se deriva de los eventos del bus. Es PURO: recibe el evento y la
// hora, y devuelve el estado nuevo. Asi la UI no decide nada por su cuenta y el
// comportamiento se prueba sin navegador.
//
// El contador es una APROXIMACION hasta que el sidecar exponga la lectura de la
// cola local (`registerOfflineTrayReader`); cuando exista, `mergeTraySnapshot`
// reemplaza los numeros con los reales.

const AHORA = "2026-03-10T14:05:00.000Z";

/* ------------------------------------------------------------------ */
/* Venta guardada local (S2, A3)                                       */
/* ------------------------------------------------------------------ */

// A3: sin conexion el indicador dice que se esta guardando local, y cada venta
// cobrada suma una fila a la bandeja con su monto y su hora.
test("una venta guardada local suma una fila pendiente y marca sin conexion (S2, A3)", () => {
  const despues = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 2_500 },
    AHORA,
  );

  assert.equal(despues.offline, true);
  assert.deepEqual(despues.items, [
    { orderId: "ORD-1", total: 2_500, at: AHORA, state: "pending" },
  ]);
  assert.deepEqual(despues.counts, { pending: 1, conflicts: 0, incidents: 0 });
});

// D12: el mismo id no se cuenta dos veces aunque el cobro se reintente.
test("la misma venta local no se cuenta dos veces (D12)", () => {
  const primera = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 2_500 },
    AHORA,
  );
  const repetida = applyOfflineEvent(
    primera,
    { type: "order-saved-local", orderId: "ORD-1", total: 2_500 },
    AHORA,
  );

  assert.equal(repetida.items.length, 1);
  assert.equal(repetida.counts.pending, 1);
});

/* ------------------------------------------------------------------ */
/* Lo que necesita internet (A1, C1, C8)                               */
/* ------------------------------------------------------------------ */

test("un aviso de necesita internet marca sin conexion y conserva la operacion (C1, C8)", () => {
  const despues = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "needs-internet", operation: "cierre de caja" },
    AHORA,
  );

  assert.equal(despues.offline, true);
  assert.deepEqual(despues.notice, { kind: "needs-internet", operation: "cierre de caja" });
});

// A1: sin turno abierto el aviso es otro: lo que falta es el login, no la red.
test("sin turno abierto el aviso es no-session (A1)", () => {
  const despues = applyOfflineEvent(emptyOfflineStatus(), { type: "no-session" }, AHORA);

  assert.equal(despues.offline, true);
  assert.deepEqual(despues.notice, { kind: "no-session" });
});

/* ------------------------------------------------------------------ */
/* Ciclo de sincronizacion                                             */
/* ------------------------------------------------------------------ */

// A3: cuando vuelve la red y la cola drena, el indicador deja de decir "sin
// conexión" y la bandeja se vacia en orden FIFO.
test("un ciclo que drena la cola deja el indicador en linea y la bandeja vacia (A3)", () => {
  const conVentas = [
    { type: "order-saved-local", orderId: "ORD-1", total: 1_000 },
    { type: "order-saved-local", orderId: "ORD-2", total: 2_000 },
  ].reduce((estado, evento) => applyOfflineEvent(estado, evento, AHORA), emptyOfflineStatus());

  const despues = applyOfflineEvent(
    conVentas,
    {
      type: "sync-result",
      summary: { processed: 2, done: 2, incidents: 0, conflicts: 0, retried: 0, stoppedBy: "empty" },
    },
    "2026-03-10T14:10:00.000Z",
  );

  assert.equal(despues.offline, false);
  assert.equal(despues.syncing, false);
  assert.deepEqual(despues.items, []);
  assert.deepEqual(despues.counts, { pending: 0, conflicts: 0, incidents: 0 });
  assert.equal(despues.lastSyncAt, "2026-03-10T14:10:00.000Z");
  assert.equal(despues.notice, null);
});

// §7.1: la cola es FIFO, asi que lo que se cierra es lo mas viejo.
test("el ciclo cierra primero las ventas mas viejas (S2, §7.1)", () => {
  const conTres = [
    { type: "order-saved-local", orderId: "ORD-1", total: 100 },
    { type: "order-saved-local", orderId: "ORD-2", total: 200 },
    { type: "order-saved-local", orderId: "ORD-3", total: 300 },
  ].reduce((estado, evento) => applyOfflineEvent(estado, evento, AHORA), emptyOfflineStatus());

  const despues = applyOfflineEvent(
    conTres,
    {
      type: "sync-result",
      summary: { processed: 1, done: 1, incidents: 0, conflicts: 0, retried: 0, stoppedBy: "max" },
    },
    AHORA,
  );

  assert.deepEqual(
    despues.items.map((item) => item.orderId),
    ["ORD-2", "ORD-3"],
  );
  assert.equal(despues.counts.pending, 2);
  // `max` dejo trabajo en la cola: el ciclo sigue y el indicador lo dice.
  assert.equal(despues.syncing, true);
  assert.equal(despues.offline, false);
});

// A3/A4: si el ciclo corta por red, la terminal sigue sin conexion.
test("un ciclo cortado por red deja el indicador sin conexion (A3, A4)", () => {
  const despues = applyOfflineEvent(
    applyOfflineEvent(
      emptyOfflineStatus(),
      { type: "order-saved-local", orderId: "ORD-1", total: 100 },
      AHORA,
    ),
    {
      type: "sync-result",
      summary: { processed: 1, done: 0, incidents: 0, conflicts: 0, retried: 1, stoppedBy: "network" },
    },
    AHORA,
  );

  assert.equal(despues.offline, true);
  assert.equal(despues.syncing, false);
  assert.equal(despues.counts.pending, 1);
});

// S11/E2: el incidente de stock negativo se cuenta para que la bandeja y el
// conteo antes del cierre lo vean (no bloquea solo, §6.3).
test("el ciclo suma los incidentes de stock negativo (S11, E2)", () => {
  const despues = applyOfflineEvent(
    emptyOfflineStatus(),
    {
      type: "sync-result",
      summary: { processed: 3, done: 3, incidents: 2, conflicts: 0, retried: 0, stoppedBy: "empty" },
    },
    AHORA,
  );

  assert.equal(despues.counts.incidents, 2);
});

// Un resumen corrupto no puede mover los contadores del cierre.
test("un resumen de sincronizacion invalido lanza (§7.3)", () => {
  for (const roto of [-1, 1.5, Number.NaN]) {
    assert.throws(() =>
      applyOfflineEvent(
        emptyOfflineStatus(),
        {
          type: "sync-result",
          summary: { processed: 1, done: roto, incidents: 0, conflicts: 0, retried: 0, stoppedBy: "empty" },
        },
        AHORA,
      ),
    );
  }
});

/* ------------------------------------------------------------------ */
/* Conflictos (H4)                                                     */
/* ------------------------------------------------------------------ */

// H4: un conflicto deja de ser "pendiente" y pasa a necesitar a una persona.
test("un conflicto mueve la venta de pendiente a conflicto (H4)", () => {
  const conVenta = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 1_000 },
    AHORA,
  );
  const despues = applyOfflineEvent(conVenta, { type: "conflict", orderId: "ORD-1" }, AHORA);

  assert.deepEqual(despues.counts, { pending: 0, conflicts: 1, incidents: 0 });
  assert.equal(despues.items[0].state, "conflict");
});

test("un conflicto repetido de la misma venta no se cuenta dos veces (H4)", () => {
  const conVenta = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 1_000 },
    AHORA,
  );
  const una = applyOfflineEvent(conVenta, { type: "conflict", orderId: "ORD-1" }, AHORA);
  const dos = applyOfflineEvent(una, { type: "conflict", orderId: "ORD-1" }, AHORA);

  assert.deepEqual(dos.counts, { pending: 0, conflicts: 1, incidents: 0 });
});

// Un conflicto de una venta guardada en OTRA sesion tambien cuenta: no hay fila
// local que mostrar, pero el cierre tiene que verlo (C1).
test("un conflicto sin fila local igual cuenta para el cierre (C1, H4)", () => {
  const despues = applyOfflineEvent(emptyOfflineStatus(), { type: "conflict", orderId: "ORD-VIEJA" }, AHORA);

  assert.deepEqual(despues.counts, { pending: 0, conflicts: 1, incidents: 0 });
  assert.deepEqual(despues.items, []);
});

/* ------------------------------------------------------------------ */
/* Lo que se muestra (A3)                                              */
/* ------------------------------------------------------------------ */

test("el indicador muestra los tres estados de A3 en el orden correcto (A3)", () => {
  assert.deepEqual(resolveStatusView(emptyOfflineStatus()), {
    key: "online",
    label: "En línea",
    detail: "todo sincronizado",
  });

  const sinRed = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 100 },
    AHORA,
  );
  assert.deepEqual(resolveStatusView(sinRed), {
    key: "offline",
    label: "Sin conexión",
    detail: "guardando local",
  });

  const sincronizando = applyOfflineEvent(
    sinRed,
    {
      type: "sync-result",
      summary: { processed: 1, done: 0, incidents: 0, conflicts: 0, retried: 0, stoppedBy: "max" },
    },
    AHORA,
  );
  const vista = resolveStatusView(sincronizando);
  assert.equal(vista.key, "syncing");
  assert.equal(vista.label, "Sincronizando");
});

// Sin conexion manda sobre "sincronizando": es lo que el cajero necesita saber.
test("sin conexion gana sobre sincronizando (A3)", () => {
  const conRedYCola = applyOfflineEvent(
    emptyOfflineStatus(),
    {
      type: "sync-result",
      summary: { processed: 1, done: 0, incidents: 0, conflicts: 0, retried: 0, stoppedBy: "max" },
    },
    AHORA,
  );
  const sinRed = applyOfflineEvent(
    conRedYCola,
    { type: "needs-internet", operation: "cierre de caja" },
    AHORA,
  );

  assert.equal(resolveStatusView(sinRed).key, "offline");
});

test("el contador de pendientes se lee en castellano y en singular (C1)", () => {
  assert.equal(describePending({ pending: 0, conflicts: 0, incidents: 0 }), "Sin pendientes");
  assert.equal(describePending({ pending: 1, conflicts: 0, incidents: 0 }), "1 pendiente");
  assert.equal(describePending({ pending: 4, conflicts: 2, incidents: 0 }), "4 pendientes");
});

/* ------------------------------------------------------------------ */
/* Lector local de la cola (todavia no existe en el sidecar)           */
/* ------------------------------------------------------------------ */

// El estado de la cola real lo sabe el sidecar. La UI lo pide por un lector
// registrado; mientras no exista, no hay lectura y no hay llamada de red.
test("sin lector registrado no hay lectura de la cola local", async () => {
  registerOfflineTrayReader(null);

  assert.equal(await readOfflineTraySnapshot(), null);
});

test("el lector registrado alimenta la bandeja y un lector roto no rompe la UI", async () => {
  const snapshot = {
    items: [{ orderId: "ORD-9", total: 700, at: AHORA, state: "conflict" }],
    counts: { pending: 0, conflicts: 1, incidents: 3 },
  };

  registerOfflineTrayReader(async () => snapshot);
  assert.deepEqual(await readOfflineTraySnapshot(), snapshot);

  registerOfflineTrayReader(async () => {
    throw new Error("lector roto");
  });
  assert.equal(await readOfflineTraySnapshot(), null);

  registerOfflineTrayReader(null);
});

test("el snapshot del lector reemplaza los numeros del bus (C1, S11)", async () => {
  const delBus = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 100 },
    AHORA,
  );
  const despues = mergeTraySnapshot(delBus, {
    items: [{ orderId: "ORD-2", total: 200, at: AHORA, state: "pending" }],
    counts: { pending: 1, conflicts: 0, incidents: 1 },
  });

  assert.deepEqual(
    despues.items.map((item) => item.orderId),
    ["ORD-2"],
  );
  assert.deepEqual(despues.counts, { pending: 1, conflicts: 0, incidents: 1 });
  // El estado de conexion no lo dicta el snapshot: sigue siendo del bus.
  assert.equal(despues.offline, true);
});

// S26/B7/B2: el modo solo lectura y la intencion de venta sin resolver viajan con
// el snapshot del sidecar; la UI los muestra sin decidirlos.
test("el snapshot trae el modo solo lectura y la intencion de venta pendiente (S26)", () => {
  const conBloqueos = mergeTraySnapshot(emptyOfflineStatus(), {
    items: [],
    counts: { pending: 0, conflicts: 0, incidents: 0 },
    readOnly: { code: "LOCAL_DB_READ_ONLY", message: "La base local está dañada", details: ["ok"] },
    saleIntent: { orderId: "ORD-1", agentId: "agente-1", createdAt: AHORA },
  });

  assert.deepEqual(conBloqueos.readOnly, {
    code: "LOCAL_DB_READ_ONLY",
    message: "La base local está dañada",
    details: ["ok"],
  });
  assert.deepEqual(conBloqueos.saleIntent, {
    orderId: "ORD-1",
    agentId: "agente-1",
    createdAt: AHORA,
  });

  // Un snapshot sin bloqueos los limpia: la terminal se recupero.
  const limpio = mergeTraySnapshot(conBloqueos, {
    items: [],
    counts: { pending: 0, conflicts: 0, incidents: 0 },
  });
  assert.equal(limpio.readOnly, null);
  assert.equal(limpio.saleIntent, null);
});

/* ------------------------------------------------------------------ */
/* Que se le dice al cajero (§8)                                       */
/* ------------------------------------------------------------------ */

// A1: sin turno abierto el camino es el login, y el turno local no se pierde.
test("el aviso de sin turno manda a iniciar sesión con internet (A1)", () => {
  const aviso = describeNotice({ kind: "no-session" });

  assert.match(aviso.title, /turno abierto/i);
  assert.match(aviso.action, /sesión/i);
  assert.ok(aviso.body.length > 20);
});

// C1: el cierre se hace cuando vuelva la red; mientras tanto se sigue guardando.
test("el aviso de cierre de caja dice que se cierra al volver la conexión (C1)", () => {
  const aviso = describeNotice({ kind: "needs-internet", operation: "cierre de caja" });

  assert.match(aviso.title, /^Cierre de caja necesita internet/);
  assert.match(aviso.action, /conexión/i);
  assert.doesNotMatch(aviso.action, /traspaso/i);
});

// C8: el traspaso no se hace offline (necesita aprobacion de otro usuario).
test("el aviso de traspaso dice que no se hace sin conexión (C8)", () => {
  const aviso = describeNotice({ kind: "needs-internet", operation: "traspaso de efectivo" });

  assert.match(aviso.action, /no se hacen sin conexión/i);
  assert.match(aviso.action, /aprobación/i);
});

test("el aviso de aprobación manda al supervisor (C7)", () => {
  const aviso = describeNotice({ kind: "needs-internet", operation: "aprobación de cierre" });

  assert.match(aviso.action, /supervisor/i);
});

test("el aviso de login explica cómo seguir vendiendo con el turno abierto (A2, C6)", () => {
  const aviso = describeNotice({ kind: "needs-internet", operation: "inicio de sesión" });

  assert.match(aviso.action, /login necesita internet/i);
  assert.match(aviso.action, /turno abierto/i);
});

// D4, D5, D6: credito bloqueado, anulacion con nota de credito, devolucion
// encolada. El texto no puede prometer algo que no se hace.
test("los avisos de crédito, anulación y devolución dicen la salida real (D4, D5, D6)", () => {
  const credito = describeNotice({ kind: "needs-internet", operation: "venta a crédito" });
  assert.match(credito.action, /límite de crédito/i);

  const anulacion = describeNotice({
    kind: "needs-internet",
    operation: "nota de crédito (anulación o devolución)",
  });
  assert.match(anulacion.action, /nota de crédito/i);
  assert.match(anulacion.action, /nunca se anula en local/i);

  const devolucion = describeNotice({ kind: "needs-internet", operation: "devolución" });
  assert.match(devolucion.action, /se encola/i);
});

test("una operación sin guía propia no queda sin instrucción (§8)", () => {
  const aviso = describeNotice({ kind: "needs-internet", operation: "pagos" });

  assert.ok(aviso.action.length > 20);
  assert.match(aviso.action, /conexión/i);
});

/* ------------------------------------------------------------------ */
/* Sonda de conectividad y emision de sync-result (S21, A7, D11)        */
/* ------------------------------------------------------------------ */

// A7/D11: la sonda con histeresis actualiza el estado del indicador, y al volver
// la conectividad limpia el aviso viejo.
test("la sonda marca sin conexión y al volver limpia el aviso (A7, D11)", () => {
  const offline = applyOfflineEvent(
    applyOfflineEvent(emptyOfflineStatus(), { type: "order-saved-local", orderId: "ORD-1", total: 100 }, AHORA),
    { type: "connectivity", offline: true },
    AHORA,
  );
  assert.equal(offline.offline, true);
  assert.equal(resolveStatusView(offline).key, "offline");

  const online = applyOfflineEvent(
    applyOfflineEvent(offline, { type: "needs-internet", operation: "cierre de caja" }, AHORA),
    { type: "connectivity", offline: false },
    AHORA,
  );
  assert.equal(online.offline, false);
  assert.equal(online.notice, null);
  assert.equal(resolveStatusView(online).key, "online");
});

// D11/S21: el resumen que deja el loop del sidecar se convierte en UN evento
// sync-result cuando aparece por primera vez; el mismo no se vuelve a aplicar.
test("el ultimo resumen del sidecar se emite una sola vez (D11, S21)", () => {
  const summary = {
    processed: 1,
    done: 1,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  };
  const lastSync = { summary, at: "2026-03-10T14:10:00.000Z" };

  const primero = syncResultEventFrom(lastSync, null);
  assert.deepEqual(primero.event, { type: "sync-result", summary });
  assert.equal(primero.seenAt, lastSync.at);

  const repetido = syncResultEventFrom(lastSync, primero.seenAt);
  assert.equal(repetido.event, null);
  assert.equal(repetido.seenAt, primero.seenAt);

  assert.deepEqual(syncResultEventFrom(undefined, null), { event: null, seenAt: null });
  assert.deepEqual(syncResultEventFrom({ summary: null, at: null }, null), {
    event: null,
    seenAt: null,
  });
});
