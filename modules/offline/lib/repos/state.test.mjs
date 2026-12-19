import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import { getMeta, getNumberMeta, setMeta } from "./meta.ts";
import { loadAgent, loadPermits, saveAgent } from "./agent-cache.ts";
import { hasApplied, loadApplied, recordApplied } from "./inbox.ts";
import { listRecentSyncLog, logSync } from "./sync-log.ts";

// Estado local del turno (S3, S7 de `odd/tasks/pos-offline-desktop.md`): metadatos,
// agente cacheado, inbox de respuestas aplicadas y bitacora de sincronizacion.
// Nada de esto puede perderse al cerrar la app sin internet.

// S7: los metadatos se leen y se escriben.
test("getMeta/setMeta guardan y actualizan claves (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "meta");

  assert.equal(getMeta(driver, "last_full_sync"), null);

  setMeta(driver, "last_full_sync", "2026-01-01T09:00:00.000Z");
  assert.equal(getMeta(driver, "last_full_sync"), "2026-01-01T09:00:00.000Z");

  setMeta(driver, "last_full_sync", "2026-01-01T10:00:00.000Z");
  assert.equal(getMeta(driver, "last_full_sync"), "2026-01-01T10:00:00.000Z");

  const filas = driver.get("SELECT count(*) AS total FROM meta WHERE key = 'last_full_sync'");
  assert.equal(filas.total, 1);
});

// S7: un flag numerico ausente se distingue de 0, y un valor corrupto no se
// convierte en cero en silencio.
test("getNumberMeta distingue ausente, cero y corrupto (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "meta-numero");

  assert.equal(getNumberMeta(driver, "offline_sale_count"), null);

  setMeta(driver, "offline_sale_count", "0");
  assert.equal(getNumberMeta(driver, "offline_sale_count"), 0);

  setMeta(driver, "offline_sale_count", "7");
  assert.equal(getNumberMeta(driver, "offline_sale_count"), 7);

  setMeta(driver, "offline_sale_count", "siete");
  assert.throws(() => getNumberMeta(driver, "offline_sale_count"), /offline_sale_count/);
});

// S3: el agente se cachea al abrir turno con internet, con su rol y sus permisos.
test("saveAgent/loadAgent/loadPermits conservan el agente del turno (S3)", async (t) => {
  const driver = await openBaseDePrueba(t, "agente");

  assert.equal(loadAgent(driver), null);
  assert.deepEqual(loadPermits(driver, "agente-1"), []);

  saveAgent(driver, {
    id: "agente-1",
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta", "arqueo"],
    pinHash: "argon2id$hash",
    cachedAt: "2026-01-01T08:00:00.000Z",
  });

  const agente = loadAgent(driver, "agente-1");
  assert.equal(agente.name, "Marta Rojas");
  assert.equal(agente.role, "cajera");
  assert.deepEqual(agente.permits, ["venta", "arqueo"]);
  assert.equal(agente.pinHash, "argon2id$hash");

  assert.deepEqual(loadPermits(driver, "agente-1"), ["venta", "arqueo"]);

  // Sin id, se devuelve el agente cacheado mas reciente (el del turno en curso).
  saveAgent(driver, {
    id: "agente-2",
    name: "Luis Pena",
    role: "supervisor",
    permits: ["venta"],
    cachedAt: "2026-01-01T09:00:00.000Z",
  });
  assert.equal(loadAgent(driver).id, "agente-2");
});

// S3: un agente sin agente cacheado no tiene permisos (falla cerrado, nunca
// abierto).
test("loadPermits de un agente desconocido o corrupto falla cerrado (S3)", async (t) => {
  const driver = await openBaseDePrueba(t, "agente-permisos");

  saveAgent(driver, {
    id: "agente-1",
    name: "Marta Rojas",
    role: "cajera",
    permits: [],
    cachedAt: "2026-01-01T08:00:00.000Z",
  });
  driver.run("UPDATE agent_cache SET permits_json = '{roto' WHERE id = 'agente-1'");

  assert.deepEqual(loadPermits(driver, "agente-1"), []);
  assert.deepEqual(loadPermits(driver, "agente-99"), []);
});

// A6: una respuesta ya aplicada no se vuelve a aplicar.
test("recordApplied/hasApplied recuerdan la respuesta aplicada (A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "inbox");

  assert.equal(hasApplied(driver, "ORD-0001"), false);

  recordApplied(driver, "ORD-0001", { id: "ORD-0001", estado: "ok" }, "2026-01-01T10:00:00.000Z");

  assert.equal(hasApplied(driver, "ORD-0001"), true);
  assert.deepEqual(loadApplied(driver, "ORD-0001"), { id: "ORD-0001", estado: "ok" });
  assert.equal(loadApplied(driver, "ORD-0002"), null);

  // La primera respuesta es la que vale: un reintento no la reescribe.
  recordApplied(driver, "ORD-0001", { id: "ORD-0001", estado: "otra" });
  assert.deepEqual(loadApplied(driver, "ORD-0001"), { id: "ORD-0001", estado: "ok" });
});

// S7: la bitacora de sincronizacion se puede leer al reabrir la app.
test("logSync y listRecentSyncLog devuelven lo mas reciente primero (S7)", async (t) => {
  const driver = await openBaseDePrueba(t, "sync-log");

  logSync(driver, {
    at: "2026-01-01T10:00:00.000Z",
    phase: "push",
    kind: "order.created",
    outcome: "ok",
  });
  logSync(driver, {
    at: "2026-01-01T10:01:00.000Z",
    phase: "push",
    kind: "order.created",
    outcome: "error",
    error: "timeout",
    payloadExcerpt: '{"id":"ORD-0002"}',
  });

  const recientes = listRecentSyncLog(driver, 10);
  assert.equal(recientes.length, 2);
  assert.deepEqual(
    recientes.map((fila) => [fila.at, fila.outcome, fila.error]),
    [
      ["2026-01-01T10:01:00.000Z", "error", "timeout"],
      ["2026-01-01T10:00:00.000Z", "ok", null],
    ],
  );

  assert.equal(listRecentSyncLog(driver, 1).length, 1);
  assert.equal(listRecentSyncLog(driver, 0).length, 0);
});
