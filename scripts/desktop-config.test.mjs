// Contrato de `scripts/desktop-config.mjs` (T11 de
// `odd/tasks/pos-offline-desktop.md`): inyecta endpoints y pubkey del updater
// en `src-tauri/tauri.conf.json` desde el entorno, es idempotente y en un build
// de release se niega a escribir una pubkey de placeholder.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, "desktop-config.mjs");

const PLACEHOLDER = "PLACEHOLDER_TAURI_UPDATER_PUBKEY";
const REAL_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDRGOUQyMjc0MzlDM0YxRUIKUldUcjhjTTVkQ0tkVDYxVGQwQ21UQ09iMHZ6eFZSdDBNK00vQm9zYUdlN2hCT3lsTWxSSFJTMG4K";

function baseConfig() {
  return {
    productName: "Mara POS",
    version: "1.0.0",
    identifier: "com.mara.pos",
    build: { frontendDist: "http://127.0.0.1:4319" },
    app: { security: { csp: null } },
    plugins: {
      updater: {
        pubkey: PLACEHOLDER,
        endpoints: ["https://updates.marapos.invalid/desktop/updater.json"],
        dangerousInsecureTransportProtocol: false,
      },
    },
  };
}

function makeFixture(t, config = baseConfig()) {
  const dir = mkdtempSync(join(tmpdir(), "mara-desktop-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tauri.conf.json");
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  return file;
}

function run(file, args = [], env = {}) {
  const baseEnv = { ...process.env };
  // Que un entorno de CI no active el modo release por accidente.
  delete baseEnv.DESKTOP_RELEASE;
  delete baseEnv.TAURI_SIGNING_PRIVATE_KEY;
  delete baseEnv.TAURI_ENV_DEBUG;
  delete baseEnv.DESKTOP_UPDATE_BASE_URL;
  delete baseEnv.TAURI_UPDATER_PUBKEY;
  return spawnSync(process.execPath, [SCRIPT, "--config", file, ...args], {
    encoding: "utf8",
    env: { ...baseEnv, ...env },
  });
}

test("escribe endpoints y pubkey desde el entorno y es idempotente", (t) => {
  const file = makeFixture(t);
  const env = {
    DESKTOP_UPDATE_BASE_URL: "https://updates.marapos.com/",
    TAURI_UPDATER_PUBKEY: REAL_PUBKEY,
  };

  const first = run(file, [], env);
  assert.equal(first.status, 0, first.stderr);
  const afterFirst = readFileSync(file, "utf8");
  const parsed = JSON.parse(afterFirst);
  assert.deepEqual(parsed.plugins.updater.endpoints, [
    "https://updates.marapos.com/desktop/updater.json",
  ]);
  assert.equal(parsed.plugins.updater.pubkey, REAL_PUBKEY);
  assert.equal(parsed.plugins.updater.dangerousInsecureTransportProtocol, false);
  // No toca el resto de la configuracion.
  assert.equal(parsed.productName, "Mara POS");
  assert.equal(parsed.identifier, "com.mara.pos");
  assert.equal(parsed.app.security.csp, null);

  const second = run(file, [], env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(file, "utf8"), afterFirst, "segunda corrida no cambia nada");
  assert.match(second.stdout, /sin cambios/i);
});

test("acepta una URL que ya apunta al manifiesto .json", (t) => {
  const file = makeFixture(t);
  const result = run(file, [], {
    DESKTOP_UPDATE_BASE_URL: "https://cdn.marapos.com/desktop/updater.json",
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(parsed.plugins.updater.endpoints, [
    "https://cdn.marapos.com/desktop/updater.json",
  ]);
});

test("solo habilita transporte http cuando el endpoint LAN es http", (t) => {
  const file = makeFixture(t);

  const insecure = run(file, [], {
    DESKTOP_UPDATE_BASE_URL: "http://192.168.2.250",
  });
  assert.equal(insecure.status, 0, insecure.stderr);
  let parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(parsed.plugins.updater.endpoints, [
    "http://192.168.2.250/desktop/updater.json",
  ]);
  assert.equal(parsed.plugins.updater.dangerousInsecureTransportProtocol, true);

  const secure = run(file, [], {
    DESKTOP_UPDATE_BASE_URL: "https://updates.marapos.com",
  });
  assert.equal(secure.status, 0, secure.stderr);
  parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.plugins.updater.dangerousInsecureTransportProtocol, false);
});

test("en release se niega a dejar una pubkey placeholder y no escribe", (t) => {
  const file = makeFixture(t);
  const before = readFileSync(file, "utf8");

  const result = run(file, ["--release"], {
    DESKTOP_UPDATE_BASE_URL: "https://updates.marapos.com",
  });

  assert.notEqual(result.status, 0, "debe fallar en release");
  assert.match(result.stderr, /pubkey/i);
  assert.match(result.stderr, /placeholder/i);
  assert.equal(readFileSync(file, "utf8"), before, "no debe modificar la config");
});

test("en release rechaza una pubkey placeholder pasada por entorno", (t) => {
  const file = makeFixture(t);
  const result = run(file, ["--release"], {
    TAURI_UPDATER_PUBKEY: "TU_PUBKEY_AQUI",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /placeholder/i);
});

test("el build de release con firma presente activa la guarda sin flag", (t) => {
  const file = makeFixture(t);
  const result = run(file, [], {
    TAURI_SIGNING_PRIVATE_KEY: "clave-de-firma-presente",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pubkey/i);
  assert.match(result.stderr, /placeholder/i);
});

test("en release con pubkey real escribe la configuracion", (t) => {
  const file = makeFixture(t);
  const result = run(file, ["--release"], {
    DESKTOP_UPDATE_BASE_URL: "https://updates.marapos.com",
    TAURI_UPDATER_PUBKEY: REAL_PUBKEY,
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.plugins.updater.pubkey, REAL_PUBKEY);
});

test("sin variables de entorno no altera el archivo", (t) => {
  const file = makeFixture(t);
  const before = readFileSync(file, "utf8");
  const result = run(file, []);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(file, "utf8"), before);
});
