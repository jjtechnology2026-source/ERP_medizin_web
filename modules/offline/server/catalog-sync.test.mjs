import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import {
  effectiveStock,
  findByBarcode,
  upsertProducts,
} from "../lib/repos/catalog.ts";
import {
  ensureCatalogRefreshLoop,
  refreshCatalog,
  refreshCatalogIfStale,
  resetCatalogRefreshLoopForTests,
} from "./catalog-sync.ts";
import { attachDeltaSubscriber, isDeltaSubscriberConnected } from "./delta-subscriber.ts";

// S22 / S5 / casos E3, E4 de `odd/tasks/pos-offline-desktop.md`: el catalogo local
// se carga desde el backend con un TTL, se refresca por HTTP cuando vence y cuando
// el broker MQTT no esta conectado, y un delta MQTT aplica sobre los productos
// cacheados.

const NOW = "2026-12-14T10:00:00.000Z";

function medicamento(overrides = {}) {
  return {
    barCode: "7590001",
    name: "Amoxicilina 500 mg",
    price: 12.5,
    base_price: 10,
    stock: 7,
    lote: "L-1",
    ...overrides,
  };
}

function respuestaCatalogo(medications, extra = {}) {
  return {
    medications,
    next_cursor: null,
    has_more: false,
    ...extra,
  };
}

function forwarderDeCatalogo(paginas) {
  const calls = [];

  return {
    calls,
    async forward(req) {
      calls.push(req);

      if (!req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor")) {
        return { ok: false, reason: "network", message: "sin red" };
      }

      const url = new URL(req.url, "http://local");
      const cursor = url.searchParams.get("cursor");
      const pagina = paginas[cursor ?? "inicio"];

      if (pagina === undefined) {
        return { ok: true, status: 200, body: respuestaCatalogo([]) };
      }

      return { ok: true, status: 200, body: pagina };
    },
  };
}

test("descarga el catalogo del forwarder y lo guarda con precio en centimos y TTL (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-descarga");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([medicamento({ product_id: "products:P-1" })]),
  });

  const res = await refreshCatalog(driver, forwarder, {
    pharmacyId: "F-1",
    headers: { Authorization: "Bearer token-1" },
    now: NOW,
  });

  assert.equal(res.ok, true);
  assert.equal(res.products, 1);
  assert.equal(res.skipped, false);

  const fila = findByBarcode(driver, "7590001")[0];
  assert.equal(fila.productId, "products:P-1");
  assert.equal(fila.pharmacyId, "F-1");
  assert.equal(fila.lote, "L-1");
  assert.equal(fila.name, "Amoxicilina 500 mg");
  assert.equal(fila.price, 1250, "12.5 USD en centimos");
  assert.equal(fila.basePrice, 1000, "10 USD en centimos");
  assert.equal(fila.stockServer, 7);
  assert.equal(fila.syncedAt, NOW);
  assert.equal(fila.ttlAt, "2026-12-14T10:05:00.000Z");

  assert.equal(forwarder.calls.length, 1);
  assert.equal(forwarder.calls[0].method, "GET");
  assert.match(forwarder.calls[0].url, /^\/admin\/Pharmacy\/F-1\/medications\/cursor\?limit=200$/);
  assert.equal(forwarder.calls[0].headers.Authorization, "Bearer token-1");
});

test("sin product_id en la respuesta usa el codigo de barras como identidad local", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-fallback-id");
  const forwarder = forwarderDeCatalogo({ inicio: respuestaCatalogo([medicamento()]) });

  const res = await refreshCatalog(driver, forwarder, {
    pharmacyId: "F-1",
    now: NOW,
  });

  assert.equal(res.ok, true);
  const fila = findByBarcode(driver, "7590001")[0];
  assert.equal(fila.productId, "7590001");
});

test("pagina con next_cursor hasta agotar el catalogo (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-paginas");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([medicamento({ barCode: "750", product_id: "products:A", lote: "L-1" })], {
      next_cursor: "c2",
      has_more: true,
    }),
    c2: respuestaCatalogo([medicamento({ barCode: "751", product_id: "products:B", lote: "L-2" })], {
      next_cursor: "ignorado-en-ultima-pagina",
      has_more: false,
    }),
  });

  const res = await refreshCatalog(driver, forwarder, {
    pharmacyId: "F-1",
    now: NOW,
  });

  assert.equal(res.ok, true);
  assert.equal(res.products, 2);
  assert.equal(res.pages, 2);
  assert.equal(findByBarcode(driver, "750").length, 1);
  assert.equal(findByBarcode(driver, "751").length, 1);
  assert.equal(forwarder.calls.length, 2);
  assert.match(forwarder.calls[1].url, /cursor=c2/);
});

test("si la descarga falla conserva el catalogo anterior (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-falla");
  upsertProducts(driver, [
    {
      productId: "prod-viejo",
      pharmacyId: "F-1",
      lote: "L-1",
      barCode: "700",
      name: "Producto viejo",
      price: 500,
      basePrice: 400,
      stockServer: 9,
      stockServerAt: "2026-12-14T09:00:00.000Z",
      syncedAt: "2026-12-14T09:00:00.000Z",
      ttlAt: "2026-12-14T09:05:00.000Z",
    },
  ]);

  const caido = {
    async forward() {
      return { ok: false, reason: "network", message: "sin red" };
    },
  };

  const res = await refreshCatalog(driver, caido, { pharmacyId: "F-1", now: NOW });

  assert.equal(res.ok, false);
  assert.equal(res.reason, "network");
  const fila = findByBarcode(driver, "700")[0];
  assert.equal(fila.name, "Producto viejo");
  assert.equal(fila.stockServer, 9);
});

test("refreshCatalogIfStale respeta el TTL y refresca al vencer (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-ttl");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([medicamento({ stock: 10 })]),
  });

  const primera = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: NOW,
  });
  assert.equal(primera.ok, true);
  assert.equal(primera.skipped, false);
  assert.equal(forwarder.calls.length, 1);

  const fresca = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: "2026-12-14T10:02:00.000Z",
  });
  assert.equal(fresca.ok, true);
  assert.equal(fresca.skipped, true);
  assert.equal(forwarder.calls.length, 1, "dentro del TTL no se pide de nuevo");

  const vencida = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: "2026-12-14T10:06:00.000Z",
  });
  assert.equal(vencida.ok, true);
  assert.equal(vencida.skipped, false);
  assert.equal(forwarder.calls.length, 2);
});

// E4: con el suscriptor MQTT caido o no configurado, el catalogo se refresca
// igual por HTTP en un intervalo periodico.
test("con el suscriptor MQTT no conectado el catalogo se refresca por HTTP periodicamente (E4)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-loop-http");
  resetCatalogRefreshLoopForTests();
  assert.equal(isDeltaSubscriberConnected(), false);

  let llamadas = 0;
  const forwarder = {
    async forward(req) {
      if (!req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor")) {
        return { ok: false, reason: "network", message: "sin red" };
      }

      llamadas += 1;
      return {
        ok: true,
        status: 200,
        body: respuestaCatalogo([medicamento({ stock: 10 - llamadas })]),
      };
    },
  };

  try {
    ensureCatalogRefreshLoop(driver, forwarder, {
      pharmacyId: "F-1",
      ttlMs: 5,
      intervalMs: 10,
    });

    await esperarHasta(() => llamadas >= 2, 2_000);
    assert.ok(llamadas >= 2, "el loop pide el catalogo mas de una vez");
    assert.equal(isDeltaSubscriberConnected(), false);
    assert.equal(findByBarcode(driver, "7590001").length, 1);
  } finally {
    resetCatalogRefreshLoopForTests();
  }
});

// E3: cuando el catalogo existe, el delta MQTT aplica y el stock efectivo baja.
test("un delta MQTT aplica sobre el catalogo descargado y baja el stock efectivo (E3)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-delta");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([medicamento({ product_id: "products:P-1", stock: 10 })]),
  });

  await refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW });
  assert.equal(effectiveStock(driver, "products:P-1", "L-1"), 10);

  const handlers = {};
  attachDeltaSubscriber(
    driver,
    {
      on(event, handler) {
        handlers[event] = handler;
      },
      subscribe() {},
      end() {},
    },
    { url: "wss://x", pharmacyId: "F-1" },
  );

  handlers.message(
    "inventory/delta/F-1",
    Buffer.from(
      JSON.stringify({
        product_id: "products:P-1",
        lote: "L-1",
        delta: -2,
        stock_after: 8,
        origen: "Venta",
        ts: "2026-12-14T10:01:00.000Z",
      }),
    ),
  );

  assert.equal(effectiveStock(driver, "products:P-1", "L-1"), 8);
});

async function esperarHasta(condicion, timeoutMs) {
  const inicio = Date.now();

  while (!condicion()) {
    if (Date.now() - inicio > timeoutMs) {
      throw new Error("timeout esperando la condicion de la prueba");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// S23/D7: el listado de inventario del backend expone `controlled`; el cache
// local lo conserva para bloquear controlados sin stock antes de cobrar.
test("el catalogo guarda la marca de controlado del backend (S23, D7)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-controlado");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([
      medicamento({ product_id: "prod-ctl", barCode: "7590300", controlled: true }),
      medicamento({ product_id: "prod-libre", barCode: "7590301", controlled: false }),
      medicamento({ product_id: "prod-viejo", barCode: "7590302" }),
    ]),
  });

  const res = await refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW });
  assert.equal(res.ok, true);
  assert.equal(findByBarcode(driver, "7590300")[0].controlled, true);
  assert.equal(findByBarcode(driver, "7590301")[0].controlled, false);
  assert.equal(findByBarcode(driver, "7590302")[0].controlled, null);
});

// E6: el listado del backend expone el vencimiento del lote (`vencimiento`). El
// cache lo guarda por producto/lote para que la venta local pueda marcar un lote
// vencido con la fecha local. Un lote sin fecha se guarda como NULL: "sin dato"
// nunca puede leerse como una fecha.
test("el catalogo guarda el vencimiento del lote que expone el listado (E6)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-vencimiento");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([
      medicamento({ product_id: "products:P-1", lote: "L-1", vencimiento: "2026-10-10" }),
      medicamento({ product_id: "products:P-2", barCode: "7590002", lote: "L-2" }),
      medicamento({ product_id: "products:P-3", barCode: "7590003", lote: "L-3", vencimiento: null }),
      medicamento({ product_id: "products:P-4", barCode: "7590004", lote: "L-4", vencimiento: "" }),
    ]),
  });

  const res = await refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW });

  assert.equal(res.ok, true);
  assert.equal(findByBarcode(driver, "7590001")[0].vencimiento, "2026-10-10");
  assert.equal(findByBarcode(driver, "7590002")[0].vencimiento, null);
  assert.equal(findByBarcode(driver, "7590003")[0].vencimiento, null);
  assert.equal(findByBarcode(driver, "7590004")[0].vencimiento, null);
});

// S1/S22: una farmacia sin productos (respuesta valida con lista vacia) tambien
// tiene snapshot fresco: antes nunca se escribia synced_at y el TTL no avanzaba.
test("un catalogo vacio tambien respeta el TTL y no se redescarga en cada tick (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-vacio");
  const forwarder = forwarderDeCatalogo({ inicio: respuestaCatalogo([]) });

  const primera = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: NOW,
  });
  assert.equal(primera.ok, true);
  assert.equal(primera.skipped, false);
  assert.equal(forwarder.calls.length, 1);

  const fresca = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: "2026-12-14T10:02:00.000Z",
  });
  assert.equal(fresca.skipped, true);
  assert.equal(forwarder.calls.length, 1, "dentro del TTL no se pide de nuevo");

  const vencida = await refreshCatalogIfStale(driver, forwarder, {
    pharmacyId: "F-1",
    now: "2026-12-14T10:06:00.000Z",
  });
  assert.equal(vencida.skipped, false);
  assert.equal(forwarder.calls.length, 2);
});

// S1/S22: al abrir turno en otra farmacia, el loop de refresco no queda pegado a
// la primera farmacia que lo encendio.
test("el loop de catalogo sigue la farmacia vigente y no la primera (S22)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-loop-farmacia");
  resetCatalogRefreshLoopForTests();

  const pedidas = [];
  const forwarder = {
    async forward(req) {
      const match = /^\/admin\/Pharmacy\/([^/]+)\/medications\/cursor/.exec(req.url);
      const farmacia = match === null ? "?" : decodeURIComponent(match[1]);
      pedidas.push(farmacia);
      const id = farmacia === "F-2" ? "products:F2" : "products:F1";
      return {
        ok: true,
        status: 200,
        body: respuestaCatalogo([medicamento({ product_id: id, stock: 5 })]),
      };
    },
  };

  try {
    ensureCatalogRefreshLoop(driver, forwarder, {
      pharmacyId: "F-1",
      ttlMs: 5,
      intervalMs: 10,
    });
    await esperarHasta(() => pedidas.includes("F-1"), 2_000);

    ensureCatalogRefreshLoop(driver, forwarder, {
      pharmacyId: "F-2",
      ttlMs: 5,
      intervalMs: 10,
    });
    await esperarHasta(() => pedidas.includes("F-2"), 2_000);

    assert.ok(pedidas.includes("F-2"), "el loop refresca la farmacia nueva");
    assert.ok(
      findByBarcode(driver, "7590001").some((fila) => fila.productId === "products:F2"),
      "el catalogo de la farmacia nueva quedo cacheado",
    );
  } finally {
    resetCatalogRefreshLoopForTests();
  }
});


// S1/S22: si una descarga de catalogo anterior a la venta sigue en vuelo, el
// refresco post-venta forceFresh no puede reusar esa promesa vieja.
test("un refresco forceFresh espera al que esta en vuelo y descarga de nuevo (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-force-fresh");
  let liberarPrimera;
  let avisarPrimera;
  const primeraStarted = new Promise((resolve) => { avisarPrimera = resolve; });
  let llamadas = 0;
  const forwarder = {
    async forward() {
      llamadas += 1;
      if (llamadas === 1) {
        avisarPrimera();
        await new Promise((resolve) => { liberarPrimera = resolve; });
        return { ok: true, status: 200, body: respuestaCatalogo([medicamento({ product_id: "products:P-1", stock: 10 })]) };
      }
      return { ok: true, status: 200, body: respuestaCatalogo([medicamento({ product_id: "products:P-1", stock: 7 })]) };
    },
  };

  const primera = refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW });
  await primeraStarted;
  const segunda = refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW, forceFresh: true });
  liberarPrimera();

  const [r1, r2] = await Promise.all([primera, segunda]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(llamadas, 2, "se hizo una descarga nueva despues de la vieja");
  assert.equal(effectiveStock(driver, "products:P-1", "L-1"), 7);
});


// S1: el cache local guarda la alícuota de IVA del producto; sin ella, todo lo
// vendido sin red salía exento al armar la factura y el Z.
test("el catalogo local guarda el IVA del producto (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "catalog-sync-vat");
  const forwarder = forwarderDeCatalogo({
    inicio: respuestaCatalogo([medicamento({ product_id: "products:P-1", vat: 16 })]),
  });

  const res = await refreshCatalog(driver, forwarder, { pharmacyId: "F-1", now: NOW });
  assert.equal(res.ok, true);
  const fila = findByBarcode(driver, "7590001")[0];
  assert.equal(fila.vat, 16);
});

