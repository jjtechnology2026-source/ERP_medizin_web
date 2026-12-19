import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { rateRequest, RATE_URL } from "../../core/api/rate-request.ts";
import { decideRoute, localHandlerFor, proxyBaseUrl } from "./gate.ts";

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

// S23/D1: la tasa congelada del turno se lee por el mismo puerto offline-aware.
// En escritorio sin red el pedido tiene que llegar a /api/offline y caer en el
// handler local de /Rate; en web la peticion queda identica a la de siempre.

test("la tasa usa /api/offline en escritorio y /api/proxy en web (S23, D1)", () => {
  const escritorio = rateRequest({ offline: true }, "2026-12-14");
  const web = rateRequest({ offline: false }, "2026-12-14");

  assert.equal(proxyBaseUrl({ offline: true }), "/api/offline");
  assert.equal(escritorio.baseUrl, "/api/offline");
  assert.equal(web.baseUrl, "/api/proxy");
  assert.equal(RATE_URL, "/Rate");
  assert.deepEqual(escritorio, {
    baseUrl: "/api/offline",
    url: "/Rate",
    method: "GET",
    data: { Moneda: "USD", Fechavalor: "2026-12-14" },
  });
  assert.deepEqual(web, {
    baseUrl: "/api/proxy",
    url: "/Rate",
    method: "GET",
    data: { Moneda: "USD", Fechavalor: "2026-12-14" },
  });
});

test("el path de la tasa coincide con el handler local sin importar mayusculas (S23)", () => {
  assert.deepEqual(localHandlerFor("/Rate"), { kind: "rate", write: false });
  assert.deepEqual(localHandlerFor("/rate"), { kind: "rate", write: false });
  assert.equal(
    decideRoute({ offlineEnabled: true, online: false, method: "GET", path: RATE_URL }),
    "local",
  );
});

test("currency.store y el servicio de caja no saltan el cliente offline-aware (S23)", () => {
  const store = leer("../../core/store/currency.store.ts");
  const servicio = leer("../../cash-register/api/cashier-accountant.service.ts");

  for (const fuente of [store, servicio]) {
    assert.doesNotMatch(fuente, /axios\.post\("\/api\/proxy"/);
    assert.match(fuente, /rateRequest/);
  }
});
