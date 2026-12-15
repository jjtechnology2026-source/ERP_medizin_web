import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFERRED,
  LOCAL_STATUS_UNKNOWN,
  OFFLINE_OR_UNREACHABLE,
  OUTBOX_PENDING,
  TURN_OPEN,
  UP_TO_DATE,
  UPDATE_AVAILABLE,
} from "./update-state.ts";
import { checkForUpdate, installUpdate, resolveTauriInvoke } from "./updater.ts";
import { resolveCapabilities } from "./capabilities.ts";

// Reglas S28 y casos F1, F5, G1/G3 de `odd/tasks/pos-offline-desktop.md`: el
// binding del updater solo existe en escritorio; en web no se llama nada.

const DESKTOP = resolveCapabilities({ buildTarget: "desktop" });
const WEB = resolveCapabilities({ buildTarget: "web" });

const GATE_OK = { allowed: true, turnOpen: false, reasons: [] };
const GATE_TURNO_ABIERTO = {
  allowed: false,
  turnOpen: true,
  counts: { pending: 2, conflicts: 0, zPending: 0, uncountedNegatives: 0 },
  reasons: [{ code: TURN_OPEN, message: "hay un turno de caja abierto" }],
};

function invocador(resultados) {
  const llamadas = [];

  const invoke = async (comando, args) => {
    llamadas.push({ comando, args });

    if (!(comando in resultados)) {
      throw new Error(`comando inesperado: ${comando}`);
    }

    const respuesta = resultados[comando];

    if (respuesta instanceof Error) {
      throw respuesta;
    }

    return respuesta;
  };

  return { invoke, llamadas };
}

test("en web el updater no llama a Tauri aunque haya globals inyectados (G1, G3)", () => {
  const scope = {
    __TAURI_INTERNALS__: { invoke: async () => ({ status: "up_to_date" }) },
  };

  assert.equal(resolveTauriInvoke(WEB, scope), null);
  assert.equal(resolveTauriInvoke({ nativeUpdater: false }, scope), null);
  assert.equal(resolveTauriInvoke(DESKTOP, undefined), null);
});

test("en escritorio resuelve el invoke real de Tauri (F1)", async () => {
  const scope = {
    __TAURI_INTERNALS__: {
      invoke: async (comando, args) => ({ comando, args }),
    },
  };

  const invoke = resolveTauriInvoke(DESKTOP, scope);

  assert.equal(typeof invoke, "function");
  const respuesta = await invoke("update_check", { a: 1 });
  assert.deepEqual(respuesta, { comando: "update_check", args: { a: 1 } });
});

test("update disponible y turno cerrado: update_available (F1)", async () => {
  const { invoke, llamadas } = invocador({
    update_check: {
      status: "available",
      version: "1.1.0",
      currentVersion: "1.0.0",
    },
    update_gate: GATE_OK,
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, UPDATE_AVAILABLE);
  assert.equal(outcome.canInstall, true);
  assert.equal(outcome.availableVersion, "1.1.0");
  assert.equal(outcome.currentVersion, "1.0.0");
  assert.deepEqual(
    llamadas.map((llamada) => llamada.comando),
    ["update_check", "update_gate"],
  );
});

test("update disponible con turno abierto: deferred con el motivo del sidecar (F1)", async () => {
  const { invoke } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: GATE_TURNO_ABIERTO,
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, DEFERRED);
  assert.equal(outcome.canInstall, false);
  assert.equal(outcome.reasons[0].code, TURN_OPEN);
  assert.match(outcome.message, /se difiere/i);
  assert.match(outcome.message, /turno de caja abierto/i);
});

test("si el gate no contesta se difiere, nunca se instala (F1)", async () => {
  const { invoke } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: new Error("sidecar no responde"),
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, DEFERRED);
  assert.equal(outcome.canInstall, false);
  assert.equal(outcome.reasons[0].code, LOCAL_STATUS_UNKNOWN);
});

test("sin red la sonda no es 'al dia' (F5)", async () => {
  const { invoke } = invocador({
    update_check: new Error("network unreachable"),
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, OFFLINE_OR_UNREACHABLE);
  assert.notEqual(outcome.state, UP_TO_DATE);
  assert.equal(outcome.canInstall, false);
  assert.match(outcome.message, /sin conexión/i);
});

test("el updater respondiendo unreachable tampoco es 'al dia' (F5)", async () => {
  const { invoke } = invocador({
    update_check: { status: "unreachable", detail: "HTTP 503" },
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, OFFLINE_OR_UNREACHABLE);
  assert.equal(outcome.canInstall, false);
});

test("al dia no consulta el gate (F1)", async () => {
  const { invoke, llamadas } = invocador({
    update_check: { status: "up_to_date", currentVersion: "1.0.0" },
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, UP_TO_DATE);
  assert.deepEqual(
    llamadas.map((llamada) => llamada.comando),
    ["update_check"],
  );
});

test("en web checkForUpdate e installUpdate no hacen nada (G1)", async () => {
  assert.equal(await checkForUpdate(null), null);
  assert.equal(await installUpdate(null), null);
});

test("installUpdate no instala si la actualizacion esta diferida (F1)", async () => {
  const { invoke, llamadas } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: GATE_TURNO_ABIERTO,
  });

  const resultado = await installUpdate(invoke);

  assert.equal(resultado.ok, false);
  assert.equal(resultado.deferred, true);
  assert.equal(resultado.state, DEFERRED);
  assert.equal(resultado.message, resultado.outcome.message);
  assert.equal(
    llamadas.some((llamada) => llamada.comando === "update_install"),
    false,
    "con turno abierto no se invoca la instalacion",
  );
});

test("installUpdate instala cuando el turno cerro y la cola esta vacia (F1)", async () => {
  const { invoke, llamadas } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: GATE_OK,
    update_install: { installed: true, deferred: false },
  });

  const resultado = await installUpdate(invoke);

  assert.equal(resultado.ok, true);
  assert.equal(resultado.deferred, false);
  assert.equal(resultado.state, UPDATE_AVAILABLE);
  assert.equal(
    llamadas.filter((llamada) => llamada.comando === "update_install").length,
    1,
  );
});

test("si el shell rechaza la instalacion el resultado lo dice (F1)", async () => {
  const { invoke } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: GATE_OK,
    update_install: new Error("el turno se abrio durante la descarga"),
  });

  const resultado = await installUpdate(invoke);

  assert.equal(resultado.ok, false);
  assert.equal(resultado.deferred, false);
  assert.match(resultado.message, /no se pudo instalar/i);
  assert.match(resultado.message, /turno se abrio/i);
});

test("si el shell no aplico la instalacion no se reporta exito (F1)", async () => {
  const { invoke } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: GATE_OK,
    update_install: { installed: false, deferred: false, upToDate: true },
  });

  const resultado = await installUpdate(invoke);

  assert.equal(resultado.ok, false);
  assert.equal(resultado.deferred, false);
  assert.match(resultado.message, /no se pudo instalar/i);
});

test("outbox pendiente del gate se propaga como razon explicita (F1)", async () => {
  const { invoke } = invocador({
    update_check: { status: "available", version: "1.1.0", currentVersion: "1.0.0" },
    update_gate: {
      allowed: false,
      turnOpen: false,
      reasons: [
        { code: OUTBOX_PENDING, message: "quedan 3 operaciones sin sincronizar", counts: { pending: 3 } },
      ],
    },
  });

  const outcome = await checkForUpdate(invoke);

  assert.equal(outcome.state, DEFERRED);
  assert.equal(outcome.reasons[0].code, OUTBOX_PENDING);
  assert.match(outcome.message, /sin sincronizar/i);
});
