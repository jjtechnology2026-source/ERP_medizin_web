import test from "node:test";
import assert from "node:assert/strict";

import {
  emitOffline,
  offlineEventFor,
  offlineOperationFor,
  readOfflineEventFromResponse,
  subscribeOffline,
} from "./offline-events.ts";

// Bus de eventos del POS offline (S2, S9 / casos A3, C1, C8, D4, D5, D6, G1 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El bus es el unico lazo entre el transporte y la UI: la respuesta del sidecar
// se traduce a un evento y la UI escucha. Nada de esto puede lanzar ni romper una
// venta, y en web no hay nada que traducir (una respuesta normal del backend no
// emite ningun evento).

/* ------------------------------------------------------------------ */
/* Traduccion de la respuesta a evento (S2, A1)                        */
/* ------------------------------------------------------------------ */

// S2: la venta guardada local avisa al cajero. `total` viene en unidades menores
// (centimos), igual que toda la base local; si la respuesta no lo trae, es 0
// porque el aviso no lo necesita.
test("una venta guardada local se traduce a order-saved-local (S2)", () => {
  const evento = readOfflineEventFromResponse(
    { success: true, offline: true, orderId: "ORD-01JABC", message: "guardada local" },
    "/admin/Orders/insertorder",
  );

  assert.deepEqual(evento, { type: "order-saved-local", orderId: "ORD-01JABC", total: 0 });
});

test("el total de la venta local se toma de la respuesta cuando viene (S2)", () => {
  const evento = readOfflineEventFromResponse(
    { success: true, offline: true, orderId: "ORD-01JABC", total: 1_500 },
    "/admin/Orders/orders/local",
  );

  assert.deepEqual(evento, { type: "order-saved-local", orderId: "ORD-01JABC", total: 1_500 });

  // Un total que no es un numero finito no inventa plata: queda 0.
  for (const total of [null, "1500", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
    const conBasura = readOfflineEventFromResponse(
      { success: true, offline: true, orderId: "ORD-01JABC", total },
      "/admin/Orders/insertorder",
    );

    assert.equal(conBasura.total, 0, `total invalido: ${JSON.stringify(total)}`);
  }
});

// Una venta local sin id no se puede atribuir a nada: no es un evento.
test("una respuesta offline sin orderId no emite evento (S2)", () => {
  for (const payload of [
    { success: false, offline: true, message: "La orden no trae id" },
    { success: true, offline: true, orderId: "" },
    { success: true, offline: true, orderId: 42 },
    { success: true, offline: true, orderId: null },
  ]) {
    assert.equal(
      readOfflineEventFromResponse(payload, "/admin/Orders/insertorder"),
      null,
      `payload: ${JSON.stringify(payload)}`,
    );
  }
});

// A1: sin turno abierto no hay donde guardar. Es un aviso propio, no un
// "necesita internet": lo que falta es el turno (y el login, §8).
test("NO_SESSION se traduce a no-session, no a needs-internet (A1)", () => {
  const evento = readOfflineEventFromResponse(
    {
      success: false,
      offline: true,
      code: "NO_SESSION",
      message: "No hay turno abierto en esta terminal",
      orderId: "ORD-ignorado",
    },
    "/admin/Orders/insertorder",
  );

  assert.deepEqual(evento, { type: "no-session" });
});

/* ------------------------------------------------------------------ */
/* Lo que exige internet, con nombre y apellido (§8)                   */
/* ------------------------------------------------------------------ */

// C1, C8, D4, D5, D6: la operacion se nombra para que el cajero sepa que no
// puede hacer y por donde sigue. El nombre sale del path real del API.
test("NEEDS_INTERNET nombra la operacion que necesita internet (C1, C8, D4, D5, D6)", () => {
  const casos = [
    ["/admin/sesiones/cierre", "cierre de caja"],
    ["/admin/sesiones/apertura", "apertura de caja"],
    ["/admin/transacciones/traspaso", "traspaso de efectivo"],
    ["/admin/sesiones/abc/aprobacion", "aprobación de cierre"],
    ["/admin/notas-credito", "nota de crédito (anulación o devolución)"],
    ["/admin/Orders/credito", "venta a crédito"],
    ["/admin/devoluciones", "devolución"],
    ["/admin/login", "inicio de sesión"],
  ];

  for (const [url, esperado] of casos) {
    assert.deepEqual(
      readOfflineEventFromResponse({ success: false, offline: true, code: "NEEDS_INTERNET" }, url),
      { type: "needs-internet", operation: esperado },
      `url: ${url}`,
    );
  }
});

// El path viaja con query, en mayusculas y con barra final: el nombre no cambia.
test("el nombre de la operacion no depende del query ni de las mayusculas (C1)", () => {
  const esperado = { type: "needs-internet", operation: "cierre de caja" };

  assert.deepEqual(
    readOfflineEventFromResponse(
      { success: false, offline: true, code: "NEEDS_INTERNET" },
      "/Admin/Sesiones/Cierre/?dry=1",
    ),
    esperado,
  );
});

// Una ruta sin nombre conocido no queda muda: se muestra el ultimo segmento
// legible en vez de un path tecnico crudo.
test("una ruta desconocida cae en su ultimo segmento legible (C1)", () => {
  assert.equal(offlineOperationFor("/admin/inventario/importar_precios"), "importar precios");
  assert.equal(offlineOperationFor("/admin/proveedores/pagos"), "pagos");
  assert.equal(offlineOperationFor(""), "esta operación");
  assert.equal(offlineOperationFor("/"), "esta operación");
});

/* ------------------------------------------------------------------ */
/* En web no pasa nada (S9, G1)                                        */
/* ------------------------------------------------------------------ */

// G1: en la web el cliente sigue hablando con `/api/proxy` y el backend nunca
// contesta `offline: true`. Una respuesta normal no puede encender la UI offline.
test("una respuesta normal del backend no emite ningun evento (G1)", () => {
  const payloads = [
    { success: true, data: [{ id: "1" }] },
    { success: true, orderId: "ORD-01JABC", message: "orden creada" },
    { success: true, offline: false, orderId: "ORD-01JABC" },
    { success: false, message: "no encontrado" },
    { code: "OTRO_CODIGO", offline: true },
    null,
    undefined,
    "texto plano",
    42,
    [],
  ];

  for (const payload of payloads) {
    assert.equal(
      readOfflineEventFromResponse(payload, "/admin/Orders/insertorder"),
      null,
      `payload: ${JSON.stringify(payload)}`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* Suscripcion                                                         */
/* ------------------------------------------------------------------ */

// S2: el aviso de "guardada local" escucha el bus.
test("el suscriptor recibe los eventos y deja de recibirlos al desuscribirse (S2)", () => {
  const recibidos = [];
  const desuscribir = subscribeOffline((evento) => recibidos.push(evento));

  emitOffline({ type: "order-saved-local", orderId: "ORD-1", total: 900 });
  emitOffline({ type: "no-session" });
  desuscribir();
  emitOffline({ type: "no-session" });

  assert.deepEqual(recibidos, [
    { type: "order-saved-local", orderId: "ORD-1", total: 900 },
    { type: "no-session" },
  ]);
});

test("el evento llega a todos los suscriptores y desuscribir dos veces no rompe (S2)", () => {
  const a = [];
  const b = [];
  const quitarA = subscribeOffline((evento) => a.push(evento));
  const quitarB = subscribeOffline((evento) => b.push(evento));

  emitOffline({ type: "needs-internet", operation: "cierre de caja" });

  quitarA();
  quitarA();
  quitarB();
  emitOffline({ type: "no-session" });

  assert.deepEqual(a, [{ type: "needs-internet", operation: "cierre de caja" }]);
  assert.deepEqual(b, [{ type: "needs-internet", operation: "cierre de caja" }]);
});

// Un interceptor que lanza rompe la venta: un suscriptor roto no puede llevarse
// al emisor ni a los demas oyentes.
test("un suscriptor que lanza no interrumpe a los demas ni al emisor (S2)", () => {
  const antes = [];
  const despues = [];
  const quitarRoto = subscribeOffline(() => {
    throw new Error("listener roto");
  });
  const quitarAntes = subscribeOffline((evento) => antes.push(evento));
  const quitarDespues = subscribeOffline((evento) => despues.push(evento));

  assert.doesNotThrow(() => emitOffline({ type: "no-session" }));

  quitarRoto();
  quitarAntes();
  quitarDespues();

  assert.deepEqual(antes, [{ type: "no-session" }]);
  assert.deepEqual(despues, [{ type: "no-session" }]);
});

// Emitir sin nadie escuchando es el caso normal en web (G1).
test("emitir sin suscriptores no hace nada (G1)", () => {
  assert.doesNotThrow(() => emitOffline({ type: "order-saved-local", orderId: "ORD-1", total: 0 }));
});

/* ------------------------------------------------------------------ */
/* La guarda de plataforma (S9, G1)                                    */
/* ------------------------------------------------------------------ */

// G1: esta es la guarda que protege produccion. Con la capacidad apagada el
// interceptor no emite NADA, ni siquiera con una respuesta que se parece a una
// offline. Asi la web sigue comportandose exactamente igual que hoy.
test("con la capacidad apagada no se emite ningun evento, aunque la respuesta lo parezca (G1, S9)", () => {
  const parecida = { success: true, offline: true, orderId: "ORD-01JABC" };

  assert.equal(offlineEventFor({ offline: false }, parecida, "/admin/Orders/insertorder"), null);
  assert.equal(
    offlineEventFor(
      { offline: false },
      { success: false, offline: true, code: "NEEDS_INTERNET" },
      "/admin/sesiones/cierre",
    ),
    null,
  );
});

test("con la capacidad activa la guarda deja pasar el evento normal (S2, G1)", () => {
  assert.deepEqual(
    offlineEventFor(
      { offline: true },
      { success: true, offline: true, orderId: "ORD-01JABC" },
      "/admin/Orders/insertorder",
    ),
    { type: "order-saved-local", orderId: "ORD-01JABC", total: 0 },
  );
});


/* ------------------------------------------------------------------ */
/* Rutas de fondo: nunca abren el modal de "necesita internet"          */
/* ------------------------------------------------------------------ */

// El cliente manda la auditoria automatica (`/admin/audit/logs`) despues de cada
// mutacion y el POS sondea la tasa cada 60 s. Sin red esas rutas de fondo pegan
// contra el sidecar y reciben 503 NEEDS_INTERNET: eso no puede abrir el modal en
// cada venta offline ni una vez por minuto.
test("las rutas de fondo nunca se traducen a needs-internet", () => {
  const urls = [
    "/admin/audit/logs",
    "/Admin/Audit/Logs/",
    "/admin/audit/logs?page=1",
    "/admin/audit/other/logs",
    "/Rate",
    "/rate",
    "/Rate?Moneda=USD",
  ];

  for (const url of urls) {
    assert.equal(
      offlineEventFor(
        { offline: true },
        {
          success: false,
          offline: true,
          code: "NEEDS_INTERNET",
          message: "Esta operación necesita internet",
        },
        url,
      ),
      null,
      `url: ${url}`,
    );
  }
});

// La guarda es solo para las rutas de fondo: una operacion real que exige
// internet sigue avisando al cajero.
test("una operacion real que exige internet sigue emitiendo el aviso", () => {
  assert.deepEqual(
    offlineEventFor(
      { offline: true },
      { success: false, offline: true, code: "NEEDS_INTERNET" },
      "/admin/sesiones/cierre",
    ),
    { type: "needs-internet", operation: "cierre de caja" },
  );
});

// T20: la accion de la bandeja no cambia por si sola los contadores; pide releer
// la cola local por el mismo bus.
test("tray-refresh conserva el estado y el bus lo entrega (S16, S17)", async () => {
  const { applyOfflineEvent, emptyOfflineStatus } = await import("./offline-status.ts");
  const antes = applyOfflineEvent(
    emptyOfflineStatus(),
    { type: "order-saved-local", orderId: "ORD-1", total: 100 },
    "2026-03-10T14:05:00.000Z",
  );

  assert.deepEqual(
    applyOfflineEvent(antes, { type: "tray-refresh" }, "2026-03-10T14:06:00.000Z"),
    antes,
  );

  const recibidos = [];
  const desuscribir = subscribeOffline((evento) => recibidos.push(evento));
  emitOffline({ type: "tray-refresh" });
  desuscribir();
  assert.deepEqual(recibidos, [{ type: "tray-refresh" }]);
});
