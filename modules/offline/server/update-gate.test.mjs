import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate } from "../lib/db/migrate.ts";
import {
  LOCAL_STATUS_UNKNOWN,
  OUTBOX_PENDING,
  TURN_OPEN,
  unknownUpdateGate,
} from "../lib/update-state.ts";
import { readUpdateGate } from "./update-gate.ts";

// Regla S28 / caso F1 de `odd/tasks/pos-offline-desktop.md`: el sidecar contesta
// si la terminal puede instalarse una actualizacion. Manda el estado REAL de
// SQLite: turno abierto o cola con pendientes difieren la instalacion.

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-update-gate-"));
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

function turno(driver, status, id = "SES-1") {
  driver.run(
    `INSERT INTO session_lease
       (sesion_caja_id, caja_id, agent_id, pharmacy_id, terminal_id, serie_fiscal,
        opened_at, expires_at, max_offline_hours, signature, status, saldo_teorico_apertura,
        server_time_seen, highest_time_seen, clock_checks)
     VALUES (?, 'CAJA-1', 'AGT-1', 'F-1', 'TERM-1', NULL,
       '2026-12-14T10:00:00Z', '2026-12-14T22:00:00Z', 12, 'firma', ?, 0,
       '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', 0)`,
    [id, status],
  );
}

function cola(driver, key, kind, state, entityId = "ORD-1") {
  driver.run(
    `INSERT INTO outbox (kind, entity_id, payload_json, idempotency_key, state, attempts, created_at)
     VALUES (?, ?, '{}', ?, ?, 0, '2026-12-14T10:00:00Z')`,
    [kind, entityId, key, state],
  );
}

test("sin turno abierto ni pendientes la terminal puede actualizarse (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, true);
    assert.equal(gate.turnOpen, false);
    assert.deepEqual(gate.reasons, []);
    assert.deepEqual(gate.counts, {
      pending: 0,
      conflicts: 0,
      zPending: 0,
      uncountedNegatives: 0,
    });
  } finally {
    cerrar();
  }
});

test("un turno abierto difiere la actualizacion (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    turno(driver, "open");

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, false);
    assert.equal(gate.turnOpen, true);
    assert.deepEqual(
      gate.reasons.map((razon) => razon.code),
      [TURN_OPEN],
    );
  } finally {
    cerrar();
  }
});

test("un turno cerrado y la cola vacia dejan actualizar (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    turno(driver, "closed");
    cola(driver, "K1", "order.created", "done");

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, true);
    assert.equal(gate.turnOpen, false);
  } finally {
    cerrar();
  }
});

test("un pendiente en la cola difiere la actualizacion (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    turno(driver, "closed");
    cola(driver, "K1", "order.created", "pending");

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, false);
    assert.equal(gate.counts.pending, 1);
    assert.deepEqual(
      gate.reasons.map((razon) => razon.code),
      [OUTBOX_PENDING],
    );
  } finally {
    cerrar();
  }
});

test("un conflicto en la bandeja difiere la actualizacion (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    driver.run(
      `INSERT INTO order_local
         (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at)
       VALUES ('ORD-9', 'SES-1', 'AGT-1', 100, 'USD', '36.50',
         '2026-12-14T10:00:00Z', 'conflict', '{}', '2026-12-14T10:00:00Z')`,
    );

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, false);
    assert.equal(gate.counts.conflicts, 1);
    assert.deepEqual(
      gate.reasons.map((razon) => razon.code),
      [OUTBOX_PENDING],
    );
  } finally {
    cerrar();
  }
});

test("un Z sin registrar difiere la actualizacion (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    cola(driver, "Z1", "z.report", "pending", "SES-1");

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, false);
    assert.equal(gate.counts.zPending, 1);
  } finally {
    cerrar();
  }
});

test("un lote negativo sin contar difiere la actualizacion (F1)", async () => {
  const { driver, cerrar } = await base();

  try {
    driver.run(
      `INSERT INTO product_cache
         (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
       VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, -2, '2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-14T14:00:00Z')`,
    );

    const gate = readUpdateGate(driver);

    assert.equal(gate.allowed, false);
    assert.equal(gate.counts.uncountedNegatives, 1);
    assert.deepEqual(
      gate.reasons.map((razon) => razon.code),
      [OUTBOX_PENDING],
    );
  } finally {
    cerrar();
  }
});

test("si la base local no se puede leer la actualizacion se difiere (F1)", async () => {
  const driverRoto = {
    all() {
      throw new Error("base danada");
    },
    get() {
      throw new Error("base danada");
    },
  };

  const gate = readUpdateGate(driverRoto);

  assert.equal(gate.allowed, false);
  assert.deepEqual(
    gate.reasons.map((razon) => razon.code),
    [LOCAL_STATUS_UNKNOWN],
  );
});

test("unknownUpdateGate es el rechazo conservador con motivo explicito (F1)", () => {
  const gate = unknownUpdateGate("sidecar caido");

  assert.equal(gate.allowed, false);
  assert.deepEqual(
    gate.reasons.map((razon) => razon.code),
    [LOCAL_STATUS_UNKNOWN],
  );
  assert.match(gate.reasons[0].message, /sidecar caido/);
});
