import test from "node:test";
import assert from "node:assert/strict";

import { createHttpTransport } from "./transport.ts";
import { closeAlreadyClosed } from "./close-pending.ts";

// Transporte real de sincronizacion del POS offline (S2, S11, S15 / casos A6,
// A8, C9, E2 de `odd/tasks/pos-offline-desktop.md`).
//
// El Forwarder es FALSO y graba cada llamada: se prueba el contrato HTTP exacto
// (metodos, paths, cuerpos, headers) y la clasificacion de resultados, sin red.
// La regla de §7.3 es la que manda: un 200 del push NO es una venta aplicada.

const T0 = "2026-01-01T10:00:00.000Z";

function authFalso(headers = { Authorization: "Bearer token-1" }) {
  const calls = [];
  return {
    calls,
    headers() {
      calls.push("headers");
      return Promise.resolve(headers);
    },
  };
}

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

function item(overrides = {}) {
  return {
    seq: 1,
    kind: "order.created",
    entityId: "ORD-0001",
    payload: {
      sesionCajaId: "ses-1",
      order: {
        id: "ORD-0001",
        totalreal: 12.34,
        medications: [{ barCode: "7590001", quantity: 1, price: 12.34 }],
      },
    },
    dependsOn: null,
    idempotencyKey: "ORD-0001",
    state: "syncing",
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    createdAt: T0,
    ...overrides,
  };
}

function ok(body = {}, status = 200) {
  return { ok: true, status, body };
}

function red(message = "sin red") {
  return { ok: false, reason: "network", message };
}

function timeout(message = "timeout") {
  return { ok: false, reason: "timeout", message };
}

/* ------------------------------------------------------------------ */
/* order.created: push + confirm real (§7.3, A6, S11)                  */
/* ------------------------------------------------------------------ */

// S2/A6: la venta se manda como array de una, con `clientOrderId` = id del outbox
// y `offlineSync: true`, al endpoint de inserción con el turno en la query.
test("order.created empuja la orden con clientOrderId, offlineSync y sesion_caja_id", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.method === "POST") return ok([{ id: "ORD-0001" }], 200);
    return ok({ orderId: "ORD-0001", saleStatus: "Completed" }, 200);
  });
  const auth = authFalso();
  const transport = createHttpTransport(forwarder, auth, { sesionCajaId: "ses-options" });

  const push = await transport.push(item());

  assert.equal(push.ok, true);
  assert.equal(push.status, 200);
  assert.equal(forwarder.calls.length, 1);

  const req = forwarder.calls[0];
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/admin/Orders/insertorder?sesion_caja_id=ses-options");
  assert.deepEqual(req.data, [
    {
      id: "ORD-0001",
      totalreal: 12.34,
      medications: [{ barCode: "7590001", quantity: 1, price: 12.34 }],
      clientOrderId: "ORD-0001",
      offlineSync: true,
    },
  ]);
  assert.equal(req.headers.Authorization, "Bearer token-1");
  assert.equal(auth.calls.length, 1, "auth.headers() se espera antes de enviar");
});

// A6: sin sesion en options, el turno sale del payload de la operacion.
test("order.created toma sesion_caja_id del payload si no viene en options", async () => {
  const forwarder = forwarderFalso(() => ok([], 200));
  const transport = createHttpTransport(forwarder, authFalso());

  await transport.push(item({ payload: { sesionCajaId: "ses-payload", order: { id: "ORD-0005" } } }));

  assert.equal(forwarder.calls[0].url, "/admin/Orders/insertorder?sesion_caja_id=ses-payload");
});

// §7.3: el confirm consulta el estado real y lo mapea. 200 del push no alcanza.
test("confirm mapea cada saleStatus del endpoint por-cliente (§7.3, S11)", async () => {
  const casos = [
    [{ orderId: "ORD-1", saleStatus: "Pending" }, "pending"],
    [{ orderId: "ORD-1", saleStatus: "Completed" }, "applied"],
    [
      { orderId: "ORD-1", saleStatus: "PipelineFailed", reasonCode: "rejected_no_stock" },
      "rejected_no_stock",
    ],
    [
      { orderId: "ORD-1", saleStatus: "PipelineFailed", reasonCode: "internal" },
      "conflict",
    ],
    [{ orderId: "ORD-1", saleStatus: "Anulada" }, "conflict"],
  ];

  for (const [body, esperado] of casos) {
    const forwarder = forwarderFalso(() => ok(body, 200));
    const transport = createHttpTransport(forwarder, authFalso(), { farmaciaId: "farm-1" });

    const push = await transport.push(item());
    assert.equal(push.ok, true, "el push responde 200 en todos los casos");

    const confirm = await transport.confirm(item(), push);
    assert.equal(confirm.status, esperado, `${JSON.stringify(body)} -> ${esperado}`);
    assert.equal(forwarder.calls[1].method, "GET");
    assert.equal(forwarder.calls[1].url, "/admin/Orders/por-cliente/ORD-0001");
  }
});

// A6: un 200 del push con confirm Pending NO se aplica: la venta sigue en el
// pipeline y el motor la reintenta.
test("un push 200 con confirm Pending no se da por aplicado (§7.3, A6)", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.method === "POST") return ok([{ id: "ORD-0001" }], 200);
    return ok({ orderId: "ORD-0001", saleStatus: "Pending" }, 200);
  });
  const transport = createHttpTransport(forwarder, authFalso());

  const push = await transport.push(item());
  const confirm = await transport.confirm(item(), push);

  assert.equal(push.ok, true);
  assert.equal(confirm.status, "pending");
  assert.notEqual(confirm.status, "applied");
});

// S11: PipelineFailed + rejected_no_stock es incidente de inventario
// (`rejected_no_stock`), nunca conflicto de bandeja.
test("rejected_no_stock se confirma como incidente y no como conflicto (S11, E2)", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.method === "POST") return ok([{ id: "ORD-0001" }], 200);
    return ok(
      { orderId: "ORD-0001", saleStatus: "PipelineFailed", reasonCode: "rejected_no_stock" },
      200,
    );
  });
  const transport = createHttpTransport(forwarder, authFalso());

  const push = await transport.push(item());
  const confirm = await transport.confirm(item(), push);

  assert.equal(confirm.status, "rejected_no_stock");
  assert.notEqual(confirm.status, "conflict");
});

test("Completed con negativeStock confirmado propaga la senal de negativo auditado", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.method === "POST") return ok([{ id: "ORD-0001" }], 200);
    return ok({ orderId: "ORD-0001", saleStatus: "Completed", negativeStock: true }, 200);
  });
  const transport = createHttpTransport(forwarder, authFalso());

  const push = await transport.push(item());
  const confirm = await transport.confirm(item(), push);

  assert.equal(confirm.status, "applied");
  assert.equal(confirm.negativeStock, true);
});

// Un 404 del endpoint de estado es conflicto: no hay orden que confirmar.
test("un 404 en por-cliente confirma conflicto", async () => {
  const forwarder = forwarderFalso(() => ok({ error: "no existe" }, 404));
  const transport = createHttpTransport(forwarder, authFalso());

  const confirm = await transport.confirm(item(), { ok: true, status: 200 });

  assert.equal(confirm.status, "conflict");
});

/* ------------------------------------------------------------------ */
/* transaccion / arqueo / cierre                                       */
/* ------------------------------------------------------------------ */

// S6/C3: transaccion, arqueo y cierre se empujan con su cuerpo exacto y 2xx es
// aplicado.
test("transaccion, arqueo y cierre empujan su payload y 2xx es applied (S6, C3)", async () => {
  const casos = [
    ["transaccion", "/admin/transacciones", 201],
    ["arqueo", "/admin/arqueos", 201],
    ["cierre", "/admin/sesiones/cierre", 200],
  ];

  for (const [kind, url, status] of casos) {
    const payload = { sesion_caja_id: "ses-1", tipo: kind, monto: 10 };
    const forwarder = forwarderFalso(() => ok({ success: true }, status));
    const transport = createHttpTransport(forwarder, authFalso());
    const fila = item({ kind, entityId: `${kind}-1`, idempotencyKey: `${kind}-1`, payload });

    const push = await transport.push(fila);
    assert.equal(push.ok, true, `${kind}: push 2xx`);
    assert.equal(push.status, status);
    assert.equal(forwarder.calls[0].method, "POST");
    assert.equal(forwarder.calls[0].url, url);
    assert.deepEqual(forwarder.calls[0].data, payload);

    const confirm = await transport.confirm(fila, push);
    assert.equal(confirm.status, "applied", `${kind}: confirm 2xx aplicado`);
  }
});

// §7.4/C2: un rechazo de negocio conserva el status y se clasifica `rejected`.
test("transaccion con 409 devuelve PushResult rechazado con su status (§7.4)", async () => {
  const forwarder = forwarderFalso(() => ok({ message: "sesion cerrada" }, 409));
  const transport = createHttpTransport(forwarder, authFalso());
  const fila = item({ kind: "transaccion", payload: { tipo: "gasto" } });

  const push = await transport.push(fila);

  assert.equal(push.ok, false);
  assert.equal(push.status, 409);
  assert.equal(push.errorKind, "rejected");
});

/* ------------------------------------------------------------------ */
/* z.report: captura-maquina antes del registro (S15, C9, §10)         */
/* ------------------------------------------------------------------ */

function payloadZ() {
  return {
    capturaMaquina: {
      fiscal_date: "2026-11-14",
      z_number_maquina: 42,
      sesion_caja_id: "ses-1",
      maquina: { total: 2420, exento: 1000, base: 1210, iva: 210 },
    },
    registro: {
      z_number: 42,
      fiscal_date: "2026-11-14",
      maquina: { total: 2420, exento: 1000, base: 1210, iva: 210 },
      sesion_caja_id: "ses-1",
      origen: "maquina_fiscal",
    },
  };
}

// §10: con lectura de maquina la captura se manda PRIMERO y el registro despues.
test("z.report sube captura-maquina antes de registrar el Z (S15, §10)", async () => {
  const forwarder = forwarderFalso(() => ok({ success: true }, 201));
  const transport = createHttpTransport(forwarder, authFalso(), { farmaciaId: "farm-1" });
  const payload = payloadZ();
  const fila = item({
    kind: "z.report",
    entityId: "z:ses-1:2026-11-14:42",
    idempotencyKey: "z:ses-1:2026-11-14:42",
    payload,
  });

  const push = await transport.push(fila);

  assert.equal(push.ok, true);
  assert.equal(forwarder.calls.length, 2);
  assert.equal(
    forwarder.calls[0].url,
    "/admin/farmacias/farm-1/z-reports/captura-maquina",
  );
  assert.equal(forwarder.calls[0].method, "POST");
  assert.deepEqual(forwarder.calls[0].data, payload.capturaMaquina);
  assert.equal(forwarder.calls[1].url, "/admin/farmacias/farm-1/z-reports");
  assert.equal(forwarder.calls[1].method, "POST");
  assert.deepEqual(forwarder.calls[1].data, payload.registro);

  const confirm = await transport.confirm(fila, push);
  assert.equal(confirm.status, "applied");
});

// S15/C9: si falla la captura de la maquina, NO se registra el Z (el registro
// perderia la lectura que el backend persiste verbatim).
test("si falla la captura-maquina no se llama al registro del Z (C9)", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.url.endsWith("/captura-maquina")) return ok({ error: "lectura invalida" }, 400);
    return ok({ success: true }, 201);
  });
  const transport = createHttpTransport(forwarder, authFalso(), { farmaciaId: "farm-1" });
  const fila = item({ kind: "z.report", payload: payloadZ() });

  const push = await transport.push(fila);

  assert.equal(push.ok, false);
  assert.equal(push.status, 400);
  assert.equal(push.errorKind, "rejected");
  assert.equal(forwarder.calls.length, 1, "no se envia el registro cuando falla la captura");
});

// S15: POS80/libro no tienen lectura de maquina: solo se registra el Z.
test("z.report sin lectura de maquina solo registra el Z (S15)", async () => {
  const forwarder = forwarderFalso(() => ok({ success: true }, 201));
  const transport = createHttpTransport(forwarder, authFalso(), { farmaciaId: "farm-1" });
  const payload = {
    capturaMaquina: null,
    registro: {
      z_number: 42,
      fiscal_date: "2026-11-14",
      fiscal_serial: "farm-1-2026-11-14-42",
      sesion_caja_id: "ses-1",
      origen: "pos80",
    },
  };

  const push = await transport.push(item({ kind: "z.report", payload }));

  assert.equal(push.ok, true);
  assert.equal(forwarder.calls.length, 1);
  assert.equal(forwarder.calls[0].url, "/admin/farmacias/farm-1/z-reports");
  assert.deepEqual(forwarder.calls[0].data, payload.registro);
});

// C9: si falla el registro despues de una captura correcta, el push no es ok.
test("si falla el registro despues de la captura el push no es ok (C9)", async () => {
  const forwarder = forwarderFalso((req) => {
    if (req.url.endsWith("/captura-maquina")) return ok({ success: true }, 201);
    return ok({ error: "backend caido" }, 503);
  });
  const transport = createHttpTransport(forwarder, authFalso(), { farmaciaId: "farm-1" });

  const push = await transport.push(item({ kind: "z.report", payload: payloadZ() }));

  assert.equal(push.ok, false);
  assert.equal(push.status, 503);
  assert.equal(push.errorKind, "server");
  assert.equal(forwarder.calls.length, 2);
});

/* ------------------------------------------------------------------ */
/* Clasificacion de fallos y transporte que nunca lanza                */
/* ------------------------------------------------------------------ */

// §3: red/timeout es `network`; 400/403/409 es `rejected`; 408/429/5xx es
// `server`. Nunca se confunde un backend caido con una terminal sin red.
test("clasifica network, rejected y server segun el resultado del forwarder (§3)", async () => {
  const redForwarder = forwarderFalso(() => red());
  const timeoutForwarder = forwarderFalso(() => timeout());
  const tRed = createHttpTransport(redForwarder, authFalso());
  const tTimeout = createHttpTransport(timeoutForwarder, authFalso());
  const fila = item({ kind: "transaccion", payload: { tipo: "gasto" } });

  assert.deepEqual(await tRed.push(fila), {
    ok: false,
    errorKind: "network",
    message: "sin red",
  });
  assert.equal((await tTimeout.push(fila)).errorKind, "network");

  for (const status of [400, 403, 409]) {
    const t = createHttpTransport(forwarderFalso(() => ok({}, status)), authFalso());
    const res = await t.push(fila);
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(res.errorKind, "rejected", `${status} -> rejected`);
  }

  for (const status of [408, 429, 500, 503]) {
    const t = createHttpTransport(forwarderFalso(() => ok({}, status)), authFalso());
    const res = await t.push(fila);
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(res.errorKind, "server", `${status} -> server`);
  }
});

// §7.3/A6: el transporte NUNCA lanza; un fallo inesperado es `network` en push y
// `pending` en confirm para que el motor reintente sin quemar la venta.
test("el transporte nunca lanza: forwarder o auth que explotan se reportan (§7.3)", async () => {
  const forwarder = forwarderFalso(() => {
    throw new Error("socket colgado");
  });
  const transport = createHttpTransport(forwarder, authFalso());

  const push = await transport.push(item());
  assert.equal(push.ok, false);
  assert.equal(push.errorKind, "network");

  const confirm = await transport.confirm(item(), push);
  assert.equal(confirm.status, "pending");

  const authRota = {
    headers() {
      throw new Error("token no disponible");
    },
  };
  const transportAuth = createHttpTransport(forwarderFalso(() => ok({}, 200)), authRota);
  const pushAuth = await transportAuth.push(item());
  assert.equal(pushAuth.ok, false);
  assert.equal(pushAuth.errorKind, "network");

  // Un payload corrupto tampoco explota: se rechaza con status explicito.
  const transportZ = createHttpTransport(forwarderFalso(() => ok({}, 200)), authFalso());
  const pushZ = await transportZ.push(
    item({ kind: "z.report", payload: { registro: null, capturaMaquina: null } }),
  );
  assert.equal(pushZ.ok, false);
  assert.equal(pushZ.errorKind, "rejected");
});

// A9: un 401 es sesion vencida (reintentable tras refrescar), nunca rechazo
// definitivo de la venta.
test("un 401 del backend se clasifica como auth y no como rechazo (A9)", async () => {
  const forwarder = forwarderFalso(() => ok({ message: "token expirado" }, 401));
  const transport = createHttpTransport(forwarder, authFalso(), { sesionCajaId: "ses-1" });

  const push = await transport.push(item());

  assert.equal(push.ok, false);
  assert.equal(push.status, 401);
  assert.equal(push.errorKind, "auth");
});

// S1/A8/S26: un 200 con cuerpo vacio, HTML de portal cautivo o JSON roto no es
// un rechazo de la venta: la confirmacion queda pendiente y se reintenta.
test("un 200 con cuerpo ilegible al confirmar queda pending, no conflict (S1)", async () => {
  for (const body of ["", "<html>portal cautivo</html>", ["no", "objeto"], {}]) {
    const forwarder = forwarderFalso(() => ok(body, 200));
    const transport = createHttpTransport(forwarder, authFalso(), { sesionCajaId: "ses-1" });

    const confirm = await transport.confirm(item(), { ok: true, status: 200 });

    assert.equal(confirm.status, "pending", `body ${JSON.stringify(body)} debe reintentar`);
  }
});


// S1/A8: el push propaga retryAfterMs al motor.
test("un 429 propaga retryAfterMs al resultado del push (S1)", async () => {
  const forwarder = forwarderFalso(() => ({ ok: true, status: 429, body: { message: "espera" }, retryAfterMs: 120_000 }));
  const transport = createHttpTransport(forwarder, authFalso(), { sesionCajaId: "ses-1" });

  const push = await transport.push(item());

  assert.equal(push.ok, false);
  assert.equal(push.errorKind, "server");
  assert.equal(push.retryAfterMs, 120_000);
});


// S1/C2: si el backend dice que la sesion ya estaba cerrada, el push del cierre
// es exito idempotente y no un conflicto permanente.
test("un cierre rechazado por sesión ya cerrada se trata como aplicado (C2)", async () => {
  const res = { ok: true, status: 400, body: { success: false, message: "La sesión ya está cerrada" } };
  assert.equal(closeAlreadyClosed(res), true);

  const forwarder = forwarderFalso(() => res);
  const transport = createHttpTransport(forwarder, authFalso(), { sesionCajaId: "ses-1" });
  const cierre = item({ kind: "cierre", entityId: "ses-1", payload: { sesion_caja_id: "ses-1" } });

  const push = await transport.push(cierre);
  assert.equal(push.ok, true);
  const confirm = await transport.confirm(cierre, push);
  assert.equal(confirm.status, "applied");
});

