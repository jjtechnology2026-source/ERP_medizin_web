import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate } from "../lib/db/migrate.ts";
import { countPendingZ, countUncountedNegatives, readTraySnapshot } from "./status.ts";
import { markLotCounted } from "../lib/repos/catalog.ts";

// Reglas S2/S6/S11 y casos A3, A4, C1, C9 de `odd/tasks/pos-offline-desktop.md`:
// la bandeja y el bloqueo de cierre se alimentan de numeros EXACTOS de la cola
// local, no de lo que la pestana alcanzo a ver.

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-status-"));
  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);

  return {
    driver,
    cerrar: () => {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function venta(driver, id, status, total, creada) {
  driver.run(
    `INSERT INTO order_local
       (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at)
     VALUES (?, 'SES-1', 'AGT-1', ?, 'USD', '36.50', ?, ?, '{}', ?)`,
    [id, total, creada, status, creada],
  );
}

function cola(driver, key, kind, state, entityId) {
  driver.run(
    `INSERT INTO outbox (kind, entity_id, payload_json, idempotency_key, state, attempts, created_at)
     VALUES (?, ?, '{}', ?, ?, 0, '2026-12-14T10:00:00Z')`,
    [kind, entityId, key, state],
  );
}

test("la bandeja lista solo lo que no volvio al backend (C1)", async () => {
  const { driver, cerrar } = await base();

  try {
    venta(driver, "ORD-1", "pending", 1250, "2026-12-14T10:00:00Z");
    venta(driver, "ORD-2", "conflict", 900, "2026-12-14T10:05:00Z");
    venta(driver, "ORD-3", "synced", 700, "2026-12-14T10:06:00Z");
    venta(driver, "ORD-4", "synced_incident", 300, "2026-12-14T10:07:00Z");

    const snapshot = readTraySnapshot(driver);

    assert.deepEqual(
      snapshot.items.map((item) => item.orderId),
      ["ORD-1", "ORD-2"],
    );
    assert.deepEqual(
      snapshot.items.map((item) => item.state),
      ["pending", "conflict"],
    );
    assert.equal(snapshot.items[0].total, 1250);
    assert.equal(snapshot.items[1].total, 900);
  } finally {
    cerrar();
  }
});

test("los incidentes de stock negativo se cuentan aunque ya esten sincronizados (S11)", async () => {
  const { driver, cerrar } = await base();

  try {
    venta(driver, "ORD-1", "synced_incident", 300, "2026-12-14T10:00:00Z");
    venta(driver, "ORD-2", "synced_incident", 500, "2026-12-14T10:01:00Z");

    const snapshot = readTraySnapshot(driver);

    assert.equal(snapshot.counts.incidents, 2);
    assert.deepEqual(snapshot.items, []);
  } finally {
    cerrar();
  }
});

test("las ventas con lote vencido se cuentan como incidentes sanitarios (E6)", async () => {
  const { driver, cerrar } = await base();

  try {
    venta(driver, "ORD-1", "pending", 300, "2026-12-14T10:00:00Z");
    venta(driver, "ORD-2", "synced", 500, "2026-12-14T10:01:00Z");
    driver.run("UPDATE order_local SET expired_lot = 1 WHERE id IN ('ORD-1', 'ORD-2')");
    venta(driver, "ORD-3", "pending", 700, "2026-12-14T10:02:00Z");

    const snapshot = readTraySnapshot(driver);

    assert.equal(snapshot.counts.sanitaryIncidents, 2);
  } finally {
    cerrar();
  }
});

test("el pendiente que bloquea el cierre es el de la cola, no el de las filas (C1)", async () => {
  const { driver, cerrar } = await base();

  try {
    cola(driver, "K1", "order.created", "pending", "ORD-1");
    cola(driver, "K2", "order.created", "failed", "ORD-2");
    cola(driver, "K3", "order.created", "done", "ORD-3");
    cola(driver, "K4", "arqueo", "conflict", "SES-1");

    const snapshot = readTraySnapshot(driver);

    // pending + failed cuentan; done y conflict no cuentan como pendientes.
    assert.equal(snapshot.counts.pending, 2);
  } finally {
    cerrar();
  }
});

test("un turno sin novedades da todo en cero", async () => {
  const { driver, cerrar } = await base();

  try {
    const snapshot = readTraySnapshot(driver);

    assert.deepEqual(snapshot.items, []);
    assert.equal(snapshot.closePending, null);
    assert.deepEqual(snapshot.counts, {
      pending: 0,
      conflicts: 0,
      incidents: 0,
      sanitaryIncidents: 0,
      zPending: 0,
      uncountedNegatives: 0,
      catalogChanges: 0,
    });
  } finally {
    cerrar();
  }
});

test("el Z sin registrar se cuenta aparte porque tambien frena el cierre (C9)", async () => {
  const { driver, cerrar } = await base();

  try {
    cola(driver, "Z1", "z.report", "pending", "SES-1");
    cola(driver, "Z2", "z.report", "done", "SES-0");
    cola(driver, "O1", "order.created", "pending", "ORD-1");

    assert.equal(countPendingZ(driver), 1);
  } finally {
    cerrar();
  }
});

test("el snapshot expone los lotes negativos sin contar con producto, lote y orden (S11)", async () => {
  const { driver, cerrar } = await base();

  try {
    driver.run(
      `INSERT INTO product_cache
         (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
       VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, -2, '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-14T14:00:00Z')`,
    );
    driver.run(
      `INSERT INTO product_cache
         (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
       VALUES ('P-2', 'F-1', 'L-2', '751', 'Ibuprofeno', 100, 80, -1, '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-14T14:00:00Z')`,
    );
    venta(driver, "ORD-NEG", "pending", 100, "2026-12-14T10:00:00Z");
    driver.run("UPDATE order_local SET negative_stock = 1 WHERE id = 'ORD-NEG'");
    driver.run(
      `INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total)
       VALUES ('ORD-NEG', 'P-1', 'L-1', 1, 100, 100)`,
    );

    const snapshot = readTraySnapshot(driver);

    assert.equal(snapshot.counts.uncountedNegatives, 2);
    assert.deepEqual(snapshot.uncountedLots, [
      { productId: "P-1", lote: "L-1", orderId: "ORD-NEG" },
      { productId: "P-2", lote: "L-2", orderId: null },
    ]);

    markLotCounted(driver, "P-1", "L-1", "2026-12-14T11:00:00Z");
    markLotCounted(driver, "P-2", "L-2", "2026-12-14T11:00:00Z");

    const despues = readTraySnapshot(driver);
    assert.equal(despues.counts.uncountedNegatives, 0);
    assert.deepEqual(despues.uncountedLots, []);
  } finally {
    cerrar();
  }
});

test("un lote en negativo sin contar bloquea el cierre (S11)", async () => {
  const { driver, cerrar } = await base();

  try {
    driver.run(
      `INSERT INTO product_cache
         (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
       VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, -2, '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-14T14:00:00Z')`,
    );

    assert.equal(countUncountedNegatives(driver), 1);

    markLotCounted(driver, "P-1", "L-1", "2026-12-14T11:00:00Z");

    assert.equal(countUncountedNegatives(driver), 0);
  } finally {
    cerrar();
  }
});

// S24/T27: la venta anulada con nota de credito ya no es un conflicto. La bandeja
// la muestra como anulada mientras la devolucion siga en la cola y lleva
// refundRequested para no ofrecer ninguna de las tres salidas.
test("la venta anulada deja de ser conflicto y expone refundRequested (S24, T27)", async () => {
  const { driver, cerrar } = await base();

  try {
    driver.run(
      `INSERT INTO order_local
         (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at)
       VALUES ('ORD-1', 'SES-1', 'AGT-1', 1250, 'USD', '36.50',
         '2026-12-14T10:00:00Z', 'refunded', '{}', '2026-12-14T10:00:00Z')`,
    );
    cola(driver, "devolucion:ORD-1", "transaccion", "pending", "devolucion:ORD-1");

    const snapshot = readTraySnapshot(driver);

    assert.equal(snapshot.counts.conflicts, 0);
    assert.equal(snapshot.counts.pending, 1, "solo la devolucion queda pendiente");
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.items[0].orderId, "ORD-1");
    assert.equal(snapshot.items[0].status, "refunded");
    assert.equal(snapshot.items[0].state, "refunded");
    assert.equal(snapshot.items[0].refundRequested, true);

    // Cuando la devolucion se sube, la venta anulada deja de listarse.
    driver.run("UPDATE outbox SET state = 'done' WHERE idempotency_key = 'devolucion:ORD-1'");
    const despues = readTraySnapshot(driver);
    assert.deepEqual(despues.items, []);
    assert.equal(despues.counts.pending, 0);
    assert.equal(despues.counts.conflicts, 0);
  } finally {
    cerrar();
  }
});

// S1/C1/S24: un conflicto de Z, arqueo, transaccion o cierre es una fila que
// necesita a una persona y tiene que bloquear el cierre, no desaparecer del conteo.
test("los conflictos del outbox que no son ventas bloquean el cierre (C1, C9)", async () => {
  const { driver, cerrar } = await base();

  try {
    cola(driver, "K1", "order.created", "done", "ORD-1");
    cola(driver, "K2", "z.report", "conflict", "z:SES-1");
    cola(driver, "K3", "arqueo", "conflict", "arqueo:SES-1");

    const snapshot = readTraySnapshot(driver);

    assert.equal(snapshot.counts.conflicts, 2);
    assert.equal(snapshot.counts.pending, 0);
    assert.equal(snapshot.counts.zPending, 1, "el Z en conflicto sigue sin registrarse");
  } finally {
    cerrar();
  }
});
