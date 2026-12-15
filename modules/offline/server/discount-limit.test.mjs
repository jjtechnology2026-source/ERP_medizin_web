import test from "node:test";
import assert from "node:assert/strict";

import { pbkdf2Sync } from "node:crypto";
import { saveAgent } from "../lib/repos/agent-cache.ts";
import { upsertProducts } from "../lib/repos/catalog.ts";
import { openBaseDePrueba } from "../lib/repos/testing.mjs";
import { handleOfflineRequest } from "./dispatch.ts";

// Caso D3 de `odd/tasks/pos-offline-desktop.md`: el descuento por encima del
// limite offline se rechaza con codigo y mensaje explicitos y sin guardar nada,
// salvo que la peticion traiga un PIN de supervisor valido (requireOfflinePin).

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };
const PIN = "1234";

function verifierDePin(pin = PIN) {
  const salt = Buffer.from("sal-de-16-bytesX", "utf8");
  const hash = pbkdf2Sync(pin, salt, 210_000, 32, "sha256");
  return `pbkdf2-sha256$210000$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function configurarPin(driver, pinHash = verifierDePin()) {
  saveAgent(driver, {
    id: AGENT.id,
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta"],
    pinHash,
    cachedAt: "2026-01-01T09:00:00.000Z",
  });
}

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

function estadoVenta(driver) {
  return {
    ordenes: driver.all("SELECT id, status FROM order_local ORDER BY id").map((f) => ({ ...f })),
    outbox: driver.all("SELECT seq, kind, state, idempotency_key AS k FROM outbox ORDER BY seq").map((f) => ({ ...f })),
    stock: driver.get("SELECT count(*) AS total FROM stock_movement_local").total,
    caja: driver.get("SELECT count(*) AS total FROM cash_movement_local").total,
    lineas: driver.get("SELECT count(*) AS total FROM order_item_local").total,
  };
}

/** Pedido con descuento del 20% en la unica linea (por encima del limite de 10%). */
function modeloConDescuento(extra = {}) {
  return modeloOrden({
    medications: [
      {
        barCode: "7590001",
        name: "Amoxicilina 500 mg",
        price: 6.17,
        quantity: 2,
        lote: "L1",
        vat: 0,
        discount: 20,
      },
    ],
    ...extra,
  });
}

test("descuento sobre el limite sin PIN: rechazo explicito y nada guardado (D3)", async (t) => {
  const driver = await openBaseDePrueba(t, "d3-sin-pin");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  configurarPin(driver);
  const antes = estadoVenta(driver);

  const res = await handleOfflineRequest(pedido(driver, { body: [modeloConDescuento()] }));

  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.equal(res.body.offline, true);
  assert.equal(res.body.code, "DISCOUNT_LIMIT_EXCEEDED");
  assert.equal(res.body.requiresSupervisorPin, true);
  assert.match(res.body.message, /descuento/i);
  assert.match(res.body.message, /20%/);
  assert.match(res.body.message, /10%/);
  assert.match(res.body.message, /PIN/i);
  assert.deepEqual(estadoVenta(driver), antes, "el rechazo no escribio nada");
  assert.equal(driver.get("SELECT count(*) AS total FROM pin_attempt").total, 0);
});

test("descuento sobre el limite con PIN valido de supervisor se guarda (D3)", async (t) => {
  const driver = await openBaseDePrueba(t, "d3-pin-ok");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  configurarPin(driver);

  const res = await handleOfflineRequest(
    pedido(driver, { body: [modeloConDescuento({ supervisorPin: PIN })] }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.orderId, "ORD-0001");

  const orden = driver.get("SELECT id, status FROM order_local WHERE id = 'ORD-0001'");
  assert.deepEqual({ ...orden }, { id: "ORD-0001", status: "pending" });
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox WHERE kind = 'order.created'").total, 1);

  const intento = driver.get("SELECT result, failed_streak AS failedStreak FROM pin_attempt");
  assert.deepEqual({ ...intento }, { result: "ok", failedStreak: 0 });
});

test("descuento sobre el limite con PIN incorrecto: rechazo de PIN y nada guardado (D3)", async (t) => {
  const driver = await openBaseDePrueba(t, "d3-pin-malo");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  configurarPin(driver);
  const antes = estadoVenta(driver);

  const res = await handleOfflineRequest(
    pedido(driver, { body: [modeloConDescuento({ supervisorPin: "9999" })] }),
  );

  assert.equal(res.status, 403);
  assert.equal(res.body.code, "PIN_INVALID");
  assert.equal(res.body.attemptsLeft, 2);
  assert.deepEqual(estadoVenta(driver), antes, "un PIN invalido no guarda la venta");
});

test("un descuento dentro del limite se guarda sin PIN (D3)", async (t) => {
  const driver = await openBaseDePrueba(t, "d3-dentro");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  configurarPin(driver);

  const res = await handleOfflineRequest(
    pedido(driver, {
      body: [
        modeloOrden({
          medications: [
            {
              barCode: "7590001",
              name: "Amoxicilina 500 mg",
              price: 6.17,
              quantity: 2,
              lote: "L1",
              vat: 0,
              discount: 5,
            },
          ],
        }),
      ],
    }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.orderId, "ORD-0001");
});

test("una venta sin descuento sigue guardandose igual que antes (PRESERVE D3)", async (t) => {
  const driver = await openBaseDePrueba(t, "d3-preserve");
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  configurarPin(driver);

  const res = await handleOfflineRequest(pedido(driver));

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    success: true,
    offline: true,
    orderId: "ORD-0001",
    id: "ORD-0001",
    message: "guardada local",
  });
});
