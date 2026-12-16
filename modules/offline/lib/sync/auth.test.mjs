import test from "node:test";
import assert from "node:assert/strict";

import { runSyncCycle } from "./engine.ts";
import { encolarVenta, filaOutbox, openBaseDePrueba, transporteFalso } from "./testing.mjs";

const T0 = "2026-01-01T10:00:00.000Z";

// A9: un 401 en sync es sesion vencida, no un rechazo de negocio. La venta
// cobrada tiene que quedar reintentable y no en conflicto de bandeja.
test("un 401 en el push reintenta la fila y no la marca en conflicto (A9)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-401");
  const item = encolarVenta(driver, "ORD-0001");
  const { transport, confirms } = transporteFalso({
    push: () => ({ ok: false, status: 401, errorKind: "auth", message: "token expirado" }),
  });

  const summary = await runSyncCycle(driver, transport, { now: T0 });

  assert.equal(summary.conflicts, 0);
  assert.equal(summary.retried, 1);
  assert.equal(summary.stoppedBy, "network");
  assert.equal(confirms.length, 0);

  const row = filaOutbox(driver, item.seq);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 1);
  assert.match(row.lastError, /sesion/i);
});
