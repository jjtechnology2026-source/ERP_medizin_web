import test from "node:test";
import assert from "node:assert/strict";

import { decideRoute, localHandlerFor, proxyBaseUrl } from "./gate.ts";

// Decision de ruta offline (S1, S2, S9 / casos A1, A8, A9, G1, G3, G4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo es PURO: no abre la base, no mira la red y no lee el reloj. Recibe
// las cuatro senales que ya calculo la ruta y devuelve a donde va el request.
//
// La regla que protege produccion es la primera: con offline deshabilitado (web)
// TODO va al backend, incluso las rutas que en desktop se resolverian local. Si
// esa regla se rompe, la web empieza a contestar ventas desde una base local que
// no existe (G1).

const OFF = { offlineEnabled: false, online: true, method: "POST", path: "/admin/Orders/insertorder" };
const ON_OFFLINE = { ...OFF, offlineEnabled: true, online: false };
const ON_ONLINE = { ...OFF, offlineEnabled: true, online: true };

/* ------------------------------------------------------------------ */
/* La guarda de produccion: web siempre backend                        */
/* ------------------------------------------------------------------ */

// G1/S9: en web no hay base local ni handler. Aunque el navegador crea que esta
// sin red, el request sale al backend: la web nunca sirve una venta desde SQLite.
test("con offline deshabilitado todo va al backend (guarda de produccion, G1)", () => {
  const rutas = [
    "/admin/Orders/insertorder",
    "/admin/Orders/orders/local",
    "/admin/transacciones",
    "/admin/arqueos",
    "/admin/sesiones/activa",
    "/admin/Pharmacy/farm-1/medications/cursor",
    "/Rate",
    "/admin/sesiones/apertura",
    "/admin/login",
  ];

  for (const path of rutas) {
    for (const online of [true, false]) {
      assert.equal(
        decideRoute({ offlineEnabled: false, online, method: "POST", path }),
        "backend",
        `web tiene que ir al backend: ${path} (online=${online})`,
      );
    }
  }

  // Aunque la ruta no exista para el modo offline, en web sigue siendo backend:
  // "no soportado offline" no puede convertirse en un 503 en la web.
  assert.equal(
    decideRoute({ offlineEnabled: false, online: false, method: "GET", path: "/admin/inventario/raro" }),
    "backend",
  );
});

/* ------------------------------------------------------------------ */
/* Con red: manda el backend (A9, A10)                                 */
/* ------------------------------------------------------------------ */

// S2/A9: con red el request va al backend aunque la ruta tenga handler local. Un
// 401 no es "offline": la ruta propaga el estado y el refresh de token decide.
test("con red una escritura con handler local igual va al backend (S2, A9)", () => {
  for (const path of ["/admin/Orders/insertorder", "/admin/Orders/orders/local", "/admin/transacciones"]) {
    assert.equal(decideRoute({ ...ON_ONLINE, method: "POST", path }), "backend");
  }

  assert.equal(decideRoute({ ...ON_ONLINE, method: "GET", path: "/Rate" }), "backend");
  assert.equal(decideRoute({ ...ON_ONLINE, method: "GET", path: "/admin/sesiones/activa" }), "backend");
});

// A10: una LAN que llega al backend no es modo offline. El backend contesto, o
// sea que hay red aunque no haya salida a internet.
test("A10: si el backend responde, la venta no se guarda local", () => {
  assert.equal(
    decideRoute({ offlineEnabled: true, online: true, method: "POST", path: "/admin/Orders/insertorder" }),
    "backend",
  );
});

/* ------------------------------------------------------------------ */
/* Sin red: escritura -> outbox, lectura -> local                      */
/* ------------------------------------------------------------------ */

// §3/A5: sin red la venta y el libro de caja van a SQLite + outbox, nunca a un
// backend inalcanzable. Un cobro no puede esperar 30 s de timeout.
test("sin red una escritura con handler local se encola (§3, A5)", () => {
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "POST", path: "/admin/Orders/insertorder" }), "queue");
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "POST", path: "/admin/Orders/orders/local" }), "queue");
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "POST", path: "/admin/transacciones" }), "queue");
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "POST", path: "/admin/arqueos" }), "queue");
  assert.equal(
    decideRoute({ ...ON_OFFLINE, method: "POST", path: "/admin/farmacias/farm-1/z-reports" }),
    "queue",
  );
  assert.equal(
    decideRoute({
      ...ON_OFFLINE,
      method: "POST",
      path: "/admin/farmacias/farm-1/z-reports/captura-maquina",
    }),
    "queue",
  );
});

// §6.1: las lecturas que el POS necesita para cobrar salen del cache local.
test("sin red una lectura con handler local se resuelve local (§6.1)", () => {
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "GET", path: "/admin/sesiones/activa" }), "local");
  assert.equal(
    decideRoute({ ...ON_OFFLINE, method: "GET", path: "/admin/Pharmacy/farm-1/medications/cursor" }),
    "local",
  );
  assert.equal(decideRoute({ ...ON_OFFLINE, method: "GET", path: "/Rate" }), "local");
});

// §8/S4: lo que exige backend no se inventa local. La UI necesita este estado
// para decir "esto necesita internet" en vez de fallar en silencio (A1, S4).
test("sin red lo que no tiene handler es unsupported (§8, S4)", () => {
  const exigeInternet = [
    "/admin/login",
    "/admin/sesiones/apertura",
    "/admin/sesiones/cierre",
    "/admin/traspasos",
    "/admin/aprobaciones",
    "/admin/notas-credito",
    "/admin/Orders/cotizacion",
    "/admin/facturas",
  ];

  for (const path of exigeInternet) {
    assert.equal(
      decideRoute({ ...ON_OFFLINE, method: "POST", path }),
      "unsupported",
      `${path} exige internet`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* Tabla de handlers                                                   */
/* ------------------------------------------------------------------ */

// Cada ruta local, con su tipo y si escribe. `write` es lo que decide queue vs
// local, asi que un handler mal marcado manda una venta a "local" y la pierde.
test("localHandlerFor mapea cada ruta local con su tipo y su escritura", () => {
  const tabla = [
    ["/admin/Orders/insertorder", "order.created", true],
    ["/admin/Orders/orders/local", "order.created", true],
    ["/admin/transacciones", "transaccion", true],
    ["/admin/arqueos", "arqueo", true],
    ["/admin/farmacias/farm-1/z-reports/captura-maquina", "z.captura", true],
    ["/admin/farmacias/farm-1/z-reports", "z.report", true],
    ["/admin/sesiones/activa", "session", false],
    ["/admin/Pharmacy/farm-1/medications/cursor", "catalog", false],
    ["/Rate", "rate", false],
    ["/offline/tray/complete", "tray.complete", true],
    ["/offline/tray/substitute", "tray.substitute", true],
    ["/offline/tray/anular-devolucion", "tray.refund", true],
    // S26/B2: rutas locales de la intencion de venta (todas escriben en SQLite).
    ["/offline/sale-intent", "intent.open", true],
    ["/offline/sale-intent/clear", "intent.clear", true],
    ["/offline/sale-intent/link", "intent.link", true],
    ["/offline/sale-intent/discard", "intent.discard", true],
  ];

  for (const [path, kind, write] of tabla) {
    assert.deepEqual(localHandlerFor(path), { kind, write }, `handler de ${path}`);
  }
});

// La forma exacta del path en la web no es estable (mayusculas del backend,
// query de la sesion, barra final del cliente): las tres se toleran, y el query
// se ignora porque el handler se elige por ruta.
test("localHandlerFor tolera mayusculas, barra final y query string", () => {
  assert.deepEqual(localHandlerFor("/ADMIN/ORDERS/INSERTORDER/"), {
    kind: "order.created",
    write: true,
  });
  assert.deepEqual(localHandlerFor("/admin/Orders/orders/local?sesion_caja_id=ses-1"), {
    kind: "order.created",
    write: true,
  });
  assert.deepEqual(localHandlerFor("/admin/sesiones/activa/?caja_id=caja-1"), {
    kind: "session",
    write: false,
  });
  assert.deepEqual(localHandlerFor("/Rate?moneda=USD"), { kind: "rate", write: false });
  assert.deepEqual(localHandlerFor("/admin/Pharmacy/farm-1/medications/cursor?limit=50/"), {
    kind: "catalog",
    write: false,
  });
});

// Lo que no esta en la tabla devuelve null. El POS lo usa para no agregar a
// ciegas un producto que no esta en el catalogo local (D8).
test("localHandlerFor devuelve null en lo que no tiene handler", () => {
  for (const path of ["", "/", "/admin/Pharmacy", "/admin/Pharmacy/farm-1/medications", "/admin/login", "/Rates"]) {
    assert.equal(localHandlerFor(path), null, `${path} no tiene handler local`);
  }
});

/* ------------------------------------------------------------------ */
/* Base del transporte                                                 */
/* ------------------------------------------------------------------ */

// S1/G4: el transporte es el mismo codigo; solo cambia la base. En web tiene que
// devolver siempre el proxy de siempre: es el unico puerto del API de produccion.
test("proxyBaseUrl devuelve el proxy en web y la ruta offline en desktop (S1, G4)", () => {
  assert.equal(proxyBaseUrl({ offline: false }), "/api/proxy");
  assert.equal(proxyBaseUrl({ offline: true }), "/api/offline");
});

// El login es la unica llamada al backend que se hace sin sesion: en escritorio
// pasa por /api/offline y la guarda de token la rechazaba con "sin sesion"
// antes de llegar al backend.
test("isPublicBackendPath: /login_agent y el refresh no exigen sesion (A1, A2)", async () => {
  const { isPublicBackendPath } = await import("./gate.ts");
  assert.equal(isPublicBackendPath("/login_agent"), true);
  assert.equal(isPublicBackendPath("/LOGIN_AGENT"), true);
  assert.equal(isPublicBackendPath("/login_agent?x=1"), true);
  assert.equal(isPublicBackendPath("/auth/refresh-token"), true);
  assert.equal(isPublicBackendPath("/admin/Orders/insertorder"), false);
  assert.equal(isPublicBackendPath("/offline/status"), false);
});

test("la ruta offline reenvia el login antes de la guarda de sesion", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../../app/api/offline/route.ts", import.meta.url), "utf8");
  const publico = src.indexOf("isPublicBackendPath(url)");
  const guarda = src.indexOf("getToken({");
  assert.ok(publico > 0, "falta la rama publica");
  assert.ok(guarda > publico, "la rama publica tiene que ir antes de getToken");
  assert.match(src, /if \(!respuestaPublica\.ok\)/);
  assert.match(src, /NEEDS_INTERNET_BODY, \{ status: 503 \}/);
});
