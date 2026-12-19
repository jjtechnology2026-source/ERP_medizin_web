import test from "node:test";
import assert from "node:assert/strict";

import {
  LOCAL_STATUS_UNKNOWN,
  OUTBOX_PENDING,
  TURN_OPEN,
  UPDATE_AVAILABLE,
  OFFLINE_OR_UNREACHABLE,
  UP_TO_DATE,
  DEFERRED,
  describeUpdateState,
  resolveUpdateOutcome,
  updateGate,
} from "./update-state.ts";

// Reglas S28 y casos F1, F5 de `odd/tasks/pos-offline-desktop.md`: el ejecutable
// no se actualiza con turno abierto ni con pendientes; "sin conexión" es un
// estado propio y nunca se muestra como "al día".

const COLA_VACIA = { pending: 0, conflicts: 0, zPending: 0, uncountedNegatives: 0 };

function gate(overrides = {}) {
  return updateGate({
    turnOpen: false,
    counts: { ...COLA_VACIA, ...(overrides.counts ?? {}) },
    ...overrides,
  });
}

test("sin turno abierto y con la cola vacia la actualizacion puede instalarse (F1)", () => {
  const resultado = gate();

  assert.equal(resultado.allowed, true);
  assert.deepEqual(resultado.reasons, []);
});

test("con el turno abierto la actualizacion se difiere con el motivo explicito (F1)", () => {
  const resultado = gate({ turnOpen: true });

  assert.equal(resultado.allowed, false);
  assert.deepEqual(
    resultado.reasons.map((razon) => razon.code),
    [TURN_OPEN],
  );
  assert.match(resultado.reasons[0].message, /turno de caja abierto/i);
});

test("cada contador de la cola no vacio difiere la actualizacion (F1)", () => {
  const casos = [
    ["pending", { pending: 1 }],
    ["conflicts", { conflicts: 1 }],
    ["zPending", { zPending: 1 }],
    ["uncountedNegatives", { uncountedNegatives: 1 }],
  ];

  for (const [clave, counts] of casos) {
    const resultado = gate({ counts });

    assert.equal(resultado.allowed, false, `${clave} tiene que diferir la instalacion`);
    assert.deepEqual(
      resultado.reasons.map((razon) => razon.code),
      [OUTBOX_PENDING],
    );
    assert.match(resultado.reasons[0].message, /sin sincronizar/i);
    assert.equal(resultado.reasons[0].counts[clave], 1);
  }
});

test("turno abierto y pendientes juntos reportan las dos razones en orden (F1)", () => {
  const resultado = gate({ turnOpen: true, counts: { pending: 2, conflicts: 1 } });

  assert.equal(resultado.allowed, false);
  assert.deepEqual(
    resultado.reasons.map((razon) => razon.code),
    [TURN_OPEN, OUTBOX_PENDING],
  );
  assert.equal(resultado.reasons[1].counts.pending, 2);
  assert.equal(resultado.reasons[1].counts.conflicts, 1);
});

test("un contador corrupto lanza y no habilita la actualizacion (F1)", () => {
  for (const corrupto of [-1, 1.5, Number.NaN, "1"]) {
    assert.throws(
      () => gate({ counts: { pending: corrupto } }),
      /pending/i,
      `pending=${JSON.stringify(corrupto)} no puede habilitar la instalacion`,
    );
  }
});

test("actualizacion disponible con turno cerrado y cola vacia: update_available (F1)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    gate: gate(),
  });

  assert.equal(outcome.state, UPDATE_AVAILABLE);
  assert.equal(outcome.state, "update_available");
  assert.equal(outcome.canInstall, true);
  assert.equal(outcome.availableVersion, "1.1.0");
  assert.equal(outcome.currentVersion, "1.0.0");
  assert.deepEqual(outcome.reasons, []);
  assert.match(outcome.message, /1\.1\.0/);
});

test("actualizacion disponible con turno abierto: deferred con motivo (F1)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    gate: gate({ turnOpen: true, counts: { pending: 3 } }),
  });

  assert.equal(outcome.state, DEFERRED);
  assert.equal(outcome.state, "deferred");
  assert.equal(outcome.canInstall, false);
  assert.equal(outcome.availableVersion, "1.1.0");
  assert.deepEqual(
    outcome.reasons.map((razon) => razon.code),
    [TURN_OPEN, OUTBOX_PENDING],
  );
  assert.match(outcome.message, /se difiere/i);
  assert.match(outcome.message, /turno de caja abierto/i);
  assert.match(outcome.message, /sin sincronizar/i);
});

test("sin gate (no se pudo leer el estado local) se difiere, nunca se instala (F1)", () => {
  for (const sinGate of [null, undefined]) {
    const outcome = resolveUpdateOutcome({
      probe: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
      gate: sinGate,
    });

    assert.equal(outcome.state, DEFERRED);
    assert.equal(outcome.canInstall, false);
    assert.deepEqual(
      outcome.reasons.map((razon) => razon.code),
      [LOCAL_STATUS_UNKNOWN],
    );
    assert.match(outcome.message, /se difiere/i);
  }
});

test("un gate que rechaza sin razones igual explica el motivo (F1)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "available", version: "1.1.0" },
    gate: { allowed: false, reasons: [] },
  });

  assert.equal(outcome.state, DEFERRED);
  assert.equal(outcome.canInstall, false);
  assert.equal(outcome.reasons.length, 1);
  assert.equal(outcome.reasons[0].code, LOCAL_STATUS_UNKNOWN);
});

test("sin conexion es un estado propio y nunca 'al dia' (F5)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "unreachable", detail: "bucket caido" },
    gate: gate(),
  });

  assert.equal(outcome.state, OFFLINE_OR_UNREACHABLE);
  assert.equal(outcome.state, "offline_or_unreachable");
  assert.equal(outcome.canInstall, false);
  assert.notEqual(outcome.state, UP_TO_DATE);
  assert.match(outcome.message, /sin conexión/i);
  assert.match(outcome.message, /no se pudo consultar la actualización/i);
});

test("un estado de sonda desconocido tampoco se reporta como 'al dia' (F5)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "???" },
    gate: gate(),
  });

  assert.equal(outcome.state, OFFLINE_OR_UNREACHABLE);
  assert.notEqual(outcome.state, UP_TO_DATE);
});

test("sin actualizacion disponible el estado es up_to_date (F1)", () => {
  const outcome = resolveUpdateOutcome({
    probe: { status: "up_to_date", currentVersion: "1.0.0" },
    gate: gate({ turnOpen: true }),
  });

  assert.equal(outcome.state, UP_TO_DATE);
  assert.equal(outcome.state, "up_to_date");
  assert.equal(outcome.canInstall, false);
  assert.match(outcome.message, /al día/i);
});

test("cada estado tiene su etiqueta visible y 'sin conexión' no es 'al día' (F5)", () => {
  const etiquetas = [
    UPDATE_AVAILABLE,
    UP_TO_DATE,
    OFFLINE_OR_UNREACHABLE,
    DEFERRED,
  ].map((estado) => describeUpdateState(estado));

  for (const vista of etiquetas) {
    assert.equal(typeof vista.label, "string");
    assert.ok(vista.label.length > 0);
  }

  const sinConexion = describeUpdateState(OFFLINE_OR_UNREACHABLE);
  const alDia = describeUpdateState(UP_TO_DATE);

  assert.match(sinConexion.label, /sin conexión/i);
  assert.notEqual(sinConexion.label, alDia.label);
  assert.notEqual(describeUpdateState(DEFERRED).label, alDia.label);
});
