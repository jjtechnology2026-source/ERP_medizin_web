import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate } from "../lib/db/migrate.ts";
import { saveLease } from "../lib/repos/lease.ts";
import { findByBarcode } from "../lib/repos/catalog.ts";
import { subscribeOffline } from "../lib/offline-events.ts";
import {
  lastSyncSummary,
  loadAgentToken,
  resetSyncLoopForTests,
  resumeSyncForBoot,
  runOfflineSync,
  saveAgentToken,
} from "./sync-runner.ts";
import { isDeltaSubscriberConnected } from "./delta-subscriber.ts";

// D1 del traspaso: el motor de sync existia pero nadie lo llamaba. Este es el
// orquestador: una venta encolada sale hacia el backend y vuelve confirmada.

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-runner-"));
  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);

  saveLease(driver, {
    sesionCajaId: "SES-1",
    cajaId: "CAJA-1",
    agentId: "AGT-1",
    pharmacyId: "F-1",
    serieFiscal: null,
    openedAt: "2026-12-14T09:00:00Z",
    expiresAt: "2026-12-14T21:00:00Z",
    maxOfflineHours: 12,
    signature: "ed25519:firma",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: "2026-12-14T09:00:00Z",
  });

  driver.run(
    `INSERT INTO order_local
       (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at)
     VALUES ('ORD-1', 'SES-1', 'AGT-1', 1250, 'USD', '36.50', '2026-12-14T10:00:00Z', 'pending', '{}', '2026-12-14T10:00:00Z')`,
  );

  driver.run(
    `INSERT INTO outbox (kind, entity_id, payload_json, idempotency_key, state, attempts, created_at)
     VALUES ('order.created', 'ORD-1', '{"id":"ORD-1"}', 'ORD-1', 'pending', 0, '2026-12-14T10:00:00Z')`,
  );

  return {
    driver,
    cerrar: () => {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function forwarderFalso(urls = []) {
  return {
    async forward(req) {
      urls.push(`${req.method} ${req.url}`);

      if (req.url.startsWith("/admin/Orders/insertorder")) {
        return { ok: true, status: 200, body: [{ id: "ORD-1" }] };
      }

      if (req.url.startsWith("/admin/Orders/por-cliente/")) {
        return { ok: true, status: 200, body: { orderId: "ORD-1", saleStatus: "Completed" } };
      }

      return { ok: false, reason: "network", message: "sin red" };
    },
  };
}

test("sin token guardado no se sincroniza nada: la cola espera", async () => {
  const { driver, cerrar } = await base();

  try {
    const resumen = await runOfflineSync(driver, { forwarder: forwarderFalso() });

    assert.equal(resumen, null);
    const fila = driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-1'");
    assert.equal(fila.state, "pending");
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});

test("una venta encolada sale al backend y vuelve confirmada", async () => {
  const { driver, cerrar } = await base();

  try {
    saveAgentToken(driver, "token-de-prueba");
    const urls = [];

    const resumen = await runOfflineSync(driver, { forwarder: forwarderFalso(urls) });

    assert.equal(resumen.done, 1);
    assert.equal(resumen.stoppedBy, "empty");

    const fila = driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-1'");
    assert.equal(fila.state, "done");

    const orden = driver.get("SELECT status FROM order_local WHERE id = 'ORD-1'");
    assert.equal(orden.status, "synced");

    // Primero el push, despues la confirmacion (nunca solo el 200 del push).
    assert.match(urls[0], /^POST \/admin\/Orders\/insertorder/);
    assert.match(urls[1], /^GET \/admin\/Orders\/por-cliente\/ORD-1/);
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});

// S22/E4: con el broker MQTT caido (suscriptor no conectado), despues de que una
// venta confirma el catalogo se refresca por HTTP con el token del agente.
test("despues de una venta confirmada refresca el catalogo por HTTP sin broker (S22, E4)", async () => {
  const { driver, cerrar } = await base();

  try {
    saveAgentToken(driver, "token-sync");
    assert.equal(isDeltaSubscriberConnected(), false);
    const llamadas = [];

    const forwarder = {
      async forward(req) {
        llamadas.push(req);

        if (req.url.startsWith("/admin/Orders/insertorder")) {
          return { ok: true, status: 200, body: [{ id: "ORD-1" }] };
        }

        if (req.url.startsWith("/admin/Orders/por-cliente/")) {
          return { ok: true, status: 200, body: { orderId: "ORD-1", saleStatus: "Completed" } };
        }

        if (req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor")) {
          return {
            ok: true,
            status: 200,
            body: {
              medications: [
                {
                  product_id: "products:P-1",
                  barCode: "750",
                  name: "Paracetamol",
                  price: 2.5,
                  base_price: 2,
                  stock: 4,
                  lote: "L-1",
                },
              ],
              next_cursor: null,
              has_more: false,
            },
          };
        }

        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const resumen = await runOfflineSync(driver, {
      forwarder,
      now: "2026-12-14T10:05:00.000Z",
    });

    assert.equal(resumen.done, 1);
    const catalogo = llamadas.find((req) =>
      req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor"),
    );
    assert.notEqual(catalogo, undefined, "se refresco el catalogo por HTTP");
    assert.equal(catalogo.headers.Authorization, "Bearer token-sync");
    const fila = findByBarcode(driver, "750")[0];
    assert.equal(fila.stockServer, 4);
    assert.equal(fila.price, 250);
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});

test("el token del agente se guarda y se lee", async () => {
  const { driver, cerrar } = await base();

  try {
    assert.equal(loadAgentToken(driver), null);
    saveAgentToken(driver, "abc");
    assert.equal(loadAgentToken(driver), "abc");
    saveAgentToken(driver, "   ");
    assert.equal(loadAgentToken(driver), "abc");
  } finally {
    cerrar();
  }
});

// S21/B3/B4/B6: al reabrir la app sin internet, la primera request al sidecar
// tiene que rearmar las filas colgadas y encender el loop de sync. Si no, la cola
// se queda quieta para siempre.
test("con token guardado y lease vigente, el arranque rearma y enciende el loop (S21, B3)", async () => {
  const { driver, cerrar } = await base();

  try {
    resetSyncLoopForTests();
    saveAgentToken(driver, "token-de-prueba");
    driver.run("UPDATE outbox SET state = 'syncing' WHERE entity_id = 'ORD-1'");

    const primero = resumeSyncForBoot(driver, forwarderFalso(), {
      now: "2026-12-14T10:05:00.000Z",
      intervalMs: 3_600_000,
    });

    assert.equal(primero.resumed, true);
    assert.equal(primero.rearmed, 1, "la fila en syncing vuelve a pending");
    assert.equal(primero.startedLoop, true);

    // Otra request no crea un segundo loop ni vuelve a tocar una fila en vuelo.
    const segundo = resumeSyncForBoot(driver, forwarderFalso(), {
      now: "2026-12-14T10:05:01.000Z",
      intervalMs: 3_600_000,
    });
    assert.equal(segundo.resumed, true);
    assert.equal(segundo.rearmed, 0);
    assert.equal(segundo.startedLoop, false);

    // Dejar correr el ciclo inmediato antes de cerrar la base.
    await new Promise((resolve) => setImmediate(resolve));

    const fila = driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-1'");
    assert.equal(fila.state, "done", "el loop arrancado drena la cola sola");
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});

test("sin token o con lease vencido no se rearma ni arranca el loop (S21, A4)", async () => {
  const { driver, cerrar } = await base();

  try {
    resetSyncLoopForTests();
    driver.run("UPDATE outbox SET state = 'syncing' WHERE entity_id = 'ORD-1'");

    const sinToken = resumeSyncForBoot(driver, forwarderFalso(), {
      now: "2026-12-14T10:05:00.000Z",
      intervalMs: 3_600_000,
    });
    assert.equal(sinToken.resumed, false);
    assert.equal(sinToken.rearmed, 0);
    assert.equal(sinToken.startedLoop, false);

    saveAgentToken(driver, "token-de-prueba");
    const vencido = resumeSyncForBoot(driver, forwarderFalso(), {
      now: "2026-12-14T23:00:00.000Z",
      intervalMs: 3_600_000,
    });
    assert.equal(vencido.resumed, false);
    assert.equal(vencido.rearmed, 0);
    assert.equal(vencido.startedLoop, false);

    const fila = driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-1'");
    assert.equal(fila.state, "syncing", "no se toca la cola si el lease no habilita");
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});

// D11/S21: el resultado del ciclo queda disponible para el indicador y se
// publica como evento `sync-result` cuando drena la cola.
test("un ciclo drenado deja el ultimo resumen y emite sync-result (D11, S21)", async () => {
  const { driver, cerrar } = await base();
  const eventos = [];
  const desuscribir = subscribeOffline((event) => eventos.push(event));

  try {
    resetSyncLoopForTests();
    saveAgentToken(driver, "token-de-prueba");

    const resumen = await runOfflineSync(driver, { forwarder: forwarderFalso() });
    assert.equal(resumen.done, 1);
    assert.equal(resumen.stoppedBy, "empty");

    const ultimo = lastSyncSummary();
    assert.equal(ultimo.summary?.done, 1);
    assert.equal(ultimo.summary?.stoppedBy, "empty");
    assert.equal(typeof ultimo.at, "string");

    assert.ok(
      eventos.some(
        (event) => event.type === "sync-result" && event.summary.done === 1 && event.summary.stoppedBy === "empty",
      ),
      "el resultado del loop se publica como sync-result",
    );
  } finally {
    desuscribir();
    resetSyncLoopForTests();
    cerrar();
  }
});

// S1/A6: el loop periodico y /offline/sync comparten el mismo ciclo en vuelo.
// Dos llamadas concurrentes no pueden empujar la misma fila dos veces.
test("dos ciclos concurrentes comparten el en vuelo y empujan una sola vez", async () => {
  const { driver, cerrar } = await base();

  try {
    saveAgentToken(driver, "token-sync");
    let inserts = 0;
    let liberar;
    const compuerta = new Promise((resolve) => {
      liberar = resolve;
    });
    let avisoPrimero;
    const primero = new Promise((resolve) => {
      avisoPrimero = resolve;
    });

    const forwarder = {
      async forward(req) {
        if (req.url.startsWith("/admin/Orders/insertorder")) {
          inserts += 1;
          avisoPrimero();
          await compuerta;
          return { ok: true, status: 200, body: [{ id: "ORD-1" }] };
        }

        if (req.url.startsWith("/admin/Orders/por-cliente/")) {
          return { ok: true, status: 200, body: { orderId: "ORD-1", saleStatus: "Completed" } };
        }

        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const a = runOfflineSync(driver, { forwarder });
    await primero;
    const b = runOfflineSync(driver, { forwarder });
    liberar();

    const [resumenA, resumenB] = await Promise.all([a, b]);

    assert.equal(inserts, 1);
    assert.equal(resumenA.done, 1);
    assert.deepEqual(resumenB, resumenA);
    assert.equal(driver.get("SELECT state FROM outbox WHERE entity_id = 'ORD-1'").state, "done");
  } finally {
    resetSyncLoopForTests();
    cerrar();
  }
});
