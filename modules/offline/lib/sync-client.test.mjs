import test from "node:test";
import assert from "node:assert/strict";

import { SYNC_PATH } from "./gate.ts";
import { probeBackend, requestSyncCycle, triggerSyncCycle } from "./sync-client.ts";

// D11 / S21: la UI golpea la sonda real del sidecar (`?probe=1`) y dispara el
// ciclo de sincronizacion por `SYNC_PATH` cuando vuelve la conectividad o se
// encola una venta local.

function respuesta(body, { ok = true } = {}) {
  return {
    ok,
    async json() {
      return body;
    },
  };
}

test("la sonda pega al camino real del sidecar con ?probe=1 y lee el resultado (D11)", async () => {
  const calls = [];
  const fetchFalso = async (url, init) => {
    calls.push({ url, init });
    return respuesta({ success: true, offline: true, data: { online: false } });
  };

  const reachable = await probeBackend(fetchFalso);

  assert.equal(reachable, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/offline?probe=1");
  assert.equal(calls[0].init.method, "POST");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.url, "/Rate");
});

test("la sonda no inventa estado si el sidecar no responde o contesta raro (D11)", async () => {
  assert.equal(
    await probeBackend(async () => {
      throw new Error("sin sidecar");
    }),
    null,
  );
  assert.equal(await probeBackend(async () => respuesta({ data: {} })), null);
  assert.equal(await probeBackend(async () => respuesta({}, { ok: false })), null);
});

test("disparar el ciclo usa SYNC_PATH y emite sync-result con el resumen (S21, D11)", async () => {
  const calls = [];
  const summary = {
    processed: 1,
    done: 1,
    incidents: 0,
    conflicts: 0,
    retried: 0,
    stoppedBy: "empty",
  };
  const fetchFalso = async (url, init) => {
    calls.push({ url, init });
    return respuesta({ success: true, offline: true, data: summary });
  };
  const emitted = [];

  const result = await triggerSyncCycle(fetchFalso, (event) => emitted.push(event));

  assert.deepEqual(result, summary);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/offline");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.url, SYNC_PATH);
  assert.equal(body.method, "POST");
  assert.deepEqual(emitted, [{ type: "sync-result", summary }]);
});

test("un ciclo fallido no emite un resumen inventado (D11)", async () => {
  const emitted = [];
  const result = await triggerSyncCycle(
    async () => {
      throw new Error("red caida");
    },
    (event) => emitted.push(event),
  );

  assert.equal(result, null);
  assert.deepEqual(emitted, []);
  assert.equal(await requestSyncCycle(async () => respuesta({ data: "basura" })), null);
});
