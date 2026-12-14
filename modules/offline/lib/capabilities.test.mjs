import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeBuildTarget,
  resolveCapabilities,
} from "./capabilities.ts";

// Reglas de S1/S9 y de los casos G1-G3 (`odd/tasks/pos-offline-desktop.md`):
// web y desktop son el mismo código, y lo unico que cambia son las capacidades
// activadas. La plataforma la decide el BUILD, nunca el WebView: un navegador
// con `__TAURI__` inyectado a mano no activa nada.

test("web no activa nada de escritorio (G1)", () => {
  const capabilities = resolveCapabilities({ buildTarget: "web" });

  assert.equal(capabilities.runtime, "web");
  assert.equal(capabilities.offline, false);
  assert.equal(capabilities.outbox, false);
  assert.equal(capabilities.localLedger, false);
  assert.equal(capabilities.desktopModals, false);
  assert.equal(capabilities.nativeUpdater, false);
  assert.equal(capabilities.serviceWorkerBanner, true);
});

test("un navegador con globals de Tauri inyectados sigue siendo web (G3)", () => {
  const capabilities = resolveCapabilities({
    buildTarget: "web",
    tauriGlobals: true,
  });

  assert.equal(capabilities.runtime, "web");
  assert.equal(capabilities.offline, false);
  assert.equal(capabilities.diagnostics.tauriGlobalsIgnored, true);
});

test("desktop activa offline completo y apaga el banner de service worker (G2)", () => {
  const capabilities = resolveCapabilities({ buildTarget: "desktop" });

  assert.equal(capabilities.runtime, "desktop");
  assert.equal(capabilities.offline, true);
  assert.equal(capabilities.outbox, true);
  assert.equal(capabilities.localLedger, true);
  assert.equal(capabilities.desktopModals, true);
  assert.equal(capabilities.nativeUpdater, true);
  assert.equal(capabilities.serviceWorkerBanner, false);
});

test("desktop sin offline sigue siendo desktop para el updater", () => {
  const capabilities = resolveCapabilities({
    buildTarget: "desktop",
    offlineRequested: false,
  });

  assert.equal(capabilities.runtime, "desktop");
  assert.equal(capabilities.nativeUpdater, true);
  assert.equal(capabilities.desktopModals, true);
  assert.equal(capabilities.offline, false);
  assert.equal(capabilities.outbox, false);
  assert.equal(capabilities.localLedger, false);
});

test("un build target desconocido cae en web, nunca activa offline por accidente", () => {
  for (const raw of [
    undefined,
    null,
    "",
    "   ",
    "Desktop",
    "DESKTOP",
    "desktop ",
    " desktop",
    "prod",
    "electron",
    0,
    {},
  ]) {
    assert.equal(normalizeBuildTarget(raw), "web", `target ${JSON.stringify(raw)}`);
    assert.equal(resolveCapabilities({ buildTarget: raw }).offline, false);
  }
});

test("el modo offline no se puede activar sin ser desktop", () => {
  const capabilities = resolveCapabilities({
    buildTarget: "web",
    offlineRequested: true,
  });

  assert.equal(capabilities.offline, false);
  assert.equal(capabilities.outbox, false);
});
