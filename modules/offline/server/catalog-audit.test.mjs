import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { findByProductId } from "../lib/repos/catalog.ts";
import {
  countCatalogAudit,
  listCatalogAudit,
} from "../lib/repos/catalog-audit.ts";
import { readTraySnapshot } from "./status.ts";
import { refreshCatalog } from "./catalog-sync.ts";

// Caso E5 de `odd/tasks/pos-offline-desktop.md`: el ERP importa precios y stock
// mientras el POS esta offline. Al refrescar el catalogo tras reconectar, la
// diferencia contra el cache local se audita (producto, precio/stock local,
// precio/stock del servidor y fecha) y el conteo se expone en el snapshot local.
// Las ventas ya cobradas no se tocan.

const NOW = "2026-12-14T10:00:00.000Z";
const LATER = "2026-12-14T11:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "F-1" };

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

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

function forwarderDe(medications) {
  return {
    async forward(req) {
      if (!req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor")) {
        return { ok: false, reason: "network", message: "sin red" };
      }
      return {
        ok: true,
        status: 200,
        body: { medications, next_cursor: null, has_more: false },
      };
    },
  };
}

test("la primera descarga del catalogo no audita diferencias contra un cache vacio (E5)", async (t) => {
  const driver = await openBaseDePrueba(t, "e5-primera");

  const res = await refreshCatalog(driver, forwarderDe([medicamento()]), {
    pharmacyId: "F-1",
    now: NOW,
  });

  assert.equal(res.ok, true);
  assert.equal(countCatalogAudit(driver), 0);
  assert.deepEqual(listCatalogAudit(driver), []);
});

test("un cambio de precio y stock en el ERP mientras el POS estaba offline queda auditado (E5)", async (t) => {
  const driver = await openBaseDePrueba(t, "e5-diff");

  await refreshCatalog(driver, forwarderDe([medicamento()]), { pharmacyId: "F-1", now: NOW });

  // El POS vende offline antes de la importacion del ERP.
  driver.run(
    `INSERT INTO order_local
       (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at)
     VALUES ('ORD-1', 'ses-1', 'agente-1', 1250, 'USD', '36.5', ?, 'pending', '{}', ?)`,
    [NOW, NOW],
  );
  const ventaAntes = { ...driver.get("SELECT id, status, total FROM order_local WHERE id = 'ORD-1'") };

  // Reconecta: el ERP ya tiene otro precio y otro stock.
  const res = await refreshCatalog(
    driver,
    forwarderDe([medicamento({ price: 14.75, stock: 3 })]),
    { pharmacyId: "F-1", now: LATER },
  );

  assert.equal(res.ok, true);

  const auditoria = listCatalogAudit(driver);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].productId, "7590001");
  assert.equal(auditoria[0].lote, "L-1");
  assert.equal(auditoria[0].localPrice, 1250);
  assert.equal(auditoria[0].localStock, 7);
  assert.equal(auditoria[0].serverPrice, 1475);
  assert.equal(auditoria[0].serverStock, 3);
  assert.equal(auditoria[0].detectedAt, LATER);

  // El cache local quedo con el valor nuevo.
  const fila = findByProductId(driver, "7590001")[0];
  assert.equal(fila.price, 1475);
  assert.equal(fila.stockServer, 3);

  // El snapshot local expone el conteo para el cajero/supervisor.
  assert.equal(readTraySnapshot(driver).counts.catalogChanges, 1);

  // Las ventas ya cobradas no se tocan.
  assert.deepEqual(
    { ...driver.get("SELECT id, status, total FROM order_local WHERE id = 'ORD-1'") },
    ventaAntes,
  );
});

test("un refresco sin cambios no duplica auditoria y un producto nuevo no es una diferencia (E5)", async (t) => {
  const driver = await openBaseDePrueba(t, "e5-sin-cambios");

  await refreshCatalog(driver, forwarderDe([medicamento()]), { pharmacyId: "F-1", now: NOW });

  const igual = await refreshCatalog(driver, forwarderDe([medicamento()]), {
    pharmacyId: "F-1",
    now: LATER,
  });
  assert.equal(igual.ok, true);
  assert.equal(countCatalogAudit(driver), 0);

  const conNuevo = await refreshCatalog(
    driver,
    forwarderDe([
      medicamento(),
      medicamento({ barCode: "7590002", name: "Ibuprofeno", lote: "L-9", price: 5, stock: 12 }),
    ]),
    { pharmacyId: "F-1", now: LATER },
  );
  assert.equal(conNuevo.ok, true);
  assert.equal(countCatalogAudit(driver), 0);
  assert.equal(readTraySnapshot(driver).counts.catalogChanges, 0);
});

test("solo se audita el lote cuyo precio o stock cambio (E5)", async (t) => {
  const driver = await openBaseDePrueba(t, "e5-por-lote");

  await refreshCatalog(
    driver,
    forwarderDe([
      medicamento({ product_id: "products:P-1", lote: "L-1", stock: 7 }),
      medicamento({ product_id: "products:P-1", lote: "L-2", stock: 4 }),
    ]),
    { pharmacyId: "F-1", now: NOW },
  );

  await refreshCatalog(
    driver,
    forwarderDe([
      medicamento({ product_id: "products:P-1", lote: "L-1", stock: 7 }),
      medicamento({ product_id: "products:P-1", lote: "L-2", stock: 1 }),
    ]),
    { pharmacyId: "F-1", now: LATER },
  );

  const auditoria = listCatalogAudit(driver);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].productId, "products:P-1");
  assert.equal(auditoria[0].lote, "L-2");
  assert.equal(auditoria[0].localStock, 4);
  assert.equal(auditoria[0].serverStock, 1);
});

test("el snapshot local expone el conteo de cambios del ERP y la UI lo muestra (E5)", () => {
  const status = leer("./status.ts");
  assert.match(status, /catalogChanges/);
  assert.match(status, /countCatalogAudit/);

  const badge = leer("../components/OfflineStatusBadge.tsx");
  assert.match(badge, /catalogChanges/);

  const panel = leer("../components/OfflinePendingPanel.tsx");
  assert.match(panel, /catalogChanges/);
});
