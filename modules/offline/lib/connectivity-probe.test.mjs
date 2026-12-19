import test from "node:test";
import assert from "node:assert/strict";

import {
  PROBE_FAILURES_TO_OFFLINE,
  PROBE_SUCCESSES_TO_ONLINE,
  initialProbeState,
  recordProbeOutcome,
} from "./connectivity-probe.ts";

// A7 / D11: la sonda de conectividad tiene histeresis. Un solo fallo o un solo
// exito no cambian el estado; hacen falta N fallos para pasar a offline y M
// exitos para volver a online.

test("los umbrales de histeresis son constantes chicas y positivas (A7)", () => {
  assert.ok(Number.isInteger(PROBE_FAILURES_TO_OFFLINE));
  assert.ok(Number.isInteger(PROBE_SUCCESSES_TO_ONLINE));
  assert.ok(PROBE_FAILURES_TO_OFFLINE >= 1 && PROBE_FAILURES_TO_OFFLINE <= 5);
  assert.ok(PROBE_SUCCESSES_TO_ONLINE >= 1 && PROBE_SUCCESSES_TO_ONLINE <= 5);
});

test("N fallos consecutivos pasan a offline y M exitos vuelven a online (A7)", () => {
  let state = initialProbeState();
  assert.equal(state.online, true);

  for (let i = 1; i < PROBE_FAILURES_TO_OFFLINE; i += 1) {
    state = recordProbeOutcome(state, false);
    assert.equal(state.online, true, `fallo ${i} todavia no alcanza el umbral`);
  }

  state = recordProbeOutcome(state, false);
  assert.equal(state.online, false, `${PROBE_FAILURES_TO_OFFLINE} fallos pasan a offline`);

  for (let i = 1; i < PROBE_SUCCESSES_TO_ONLINE; i += 1) {
    state = recordProbeOutcome(state, true);
    assert.equal(state.online, false, `exito ${i} todavia no alcanza el umbral`);
  }

  state = recordProbeOutcome(state, true);
  assert.equal(state.online, true, `${PROBE_SUCCESSES_TO_ONLINE} exitos vuelven a online`);
});

test("una red que sube y baja cada minuto no oscila el indicador (A7)", () => {
  let state = initialProbeState();

  // Alternar un fallo y un exito nunca acumula N fallos ni, ya offline, M exitos.
  for (let i = 0; i < 10; i += 1) {
    state = recordProbeOutcome(state, i % 2 === 0);
    assert.equal(state.online, true);
  }

  // Llevarlo a offline y alternar de nuevo: un exito aislado no lo devuelve.
  for (let i = 0; i < PROBE_FAILURES_TO_OFFLINE; i += 1) {
    state = recordProbeOutcome(state, false);
  }
  assert.equal(state.online, false);

  for (let i = 0; i < 10; i += 1) {
    state = recordProbeOutcome(state, i % 2 === 0);
    assert.equal(state.online, false);
  }
});
