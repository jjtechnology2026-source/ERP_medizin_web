import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  APP_UPDATE_REQUIRED_CODE,
  APP_VERSION_ENV,
  appVersionBlock,
  compareVersions,
  isAppBelowMinimum,
  parseVersion,
  resolveAppVersion,
} from "./app-version.ts";

// Reglas S28 / caso F6 de `odd/tasks/pos-offline-desktop.md`: el
// `min_app_version` que viaja firmado en el lease corta la terminal vieja con un
// mensaje explicito de "actualiza la aplicación".

test("parseVersion acepta semver con v, prerelease y build (F6)", () => {
  assert.deepEqual(parseVersion("1.2.3"), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: [],
  });
  assert.equal(parseVersion("v2.0.1").major, 2);
  assert.deepEqual(parseVersion("1.0.0-beta.1+build.42").prerelease, ["beta", "1"]);
  assert.equal(parseVersion("  1.0.0  ").patch, 0);
});

test("parseVersion rechaza lo que no es una version de tres numeros (F6)", () => {
  for (const crudo of ["", "1", "1.2", "1.2.x", "latest", "1.0.0.0", null, undefined, 12]) {
    assert.equal(parseVersion(crudo), null, `no deberia parsear ${JSON.stringify(crudo)}`);
  }
});

test("compareVersions ordena por mayor, menor y parche (F6)", () => {
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
  assert.equal(compareVersions("1.2.0", "1.10.0"), -1);
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("v1.1.0", "1.1.0"), 0);
  // Prerelease es anterior a la version final, como en semver.
  assert.equal(compareVersions("1.0.0-beta", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.10"), -1);
  assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  // Sin version legible no se inventa un orden.
  assert.equal(compareVersions("1.0.0", "basura"), null);
});

test("isAppBelowMinimum solo bloquea cuando la app es realmente anterior (F6)", () => {
  assert.equal(isAppBelowMinimum("1.0.0", "1.1.0"), true);
  assert.equal(isAppBelowMinimum("1.0.0-beta", "1.0.0"), true);
  assert.equal(isAppBelowMinimum("1.1.0", "1.1.0"), false);
  assert.equal(isAppBelowMinimum("1.2.0", "1.1.9"), false);
  // Un lease viejo sin minimo (o vacio) no restringe nada.
  assert.equal(isAppBelowMinimum("1.0.0", ""), false);
  assert.equal(isAppBelowMinimum("1.0.0", null), false);
  assert.equal(isAppBelowMinimum("1.0.0", undefined), false);
  // Un minimo ilegible no inventa un bloqueo: es un error del backend, no del cajero.
  assert.equal(isAppBelowMinimum("1.0.0", "no-es-version"), false);
  // Sin version de app resoluble no se puede comparar: no se bloquea a ciegas.
  assert.equal(isAppBelowMinimum(null, "9.9.9"), false);
  assert.equal(isAppBelowMinimum("", "9.9.9"), false);
});

test("appVersionBlock explica la version exigida y como actualizar (F6)", () => {
  assert.equal(appVersionBlock("1.0.0", "1.0.0"), null);
  assert.equal(appVersionBlock("1.0.0", "1.2.0"), null);
  assert.equal(appVersionBlock("", "1.0.0"), null);
  assert.equal(appVersionBlock(null, "1.0.0"), null);
  assert.equal(appVersionBlock("2.0.0", null), null);

  const bloqueo = appVersionBlock("2.0.0", "1.0.0");

  assert.notEqual(bloqueo, null);
  assert.equal(bloqueo.code, APP_UPDATE_REQUIRED_CODE);
  assert.equal(bloqueo.code, "APP_UPDATE_REQUIRED");
  assert.equal(bloqueo.requiredVersion, "2.0.0");
  assert.equal(bloqueo.currentVersion, "1.0.0");
  assert.match(bloqueo.message, /actualiza la aplicación/i);
  assert.match(bloqueo.message, /2\.0\.0/);
  assert.match(bloqueo.message, /1\.0\.0/);
  assert.match(bloqueo.message, /instalador/i);
});

test("resolveAppVersion lee la variable del lanzador por encima de la config (F6)", () => {
  const version = resolveAppVersion({
    env: { [APP_VERSION_ENV]: " 1.4.2 " },
    cwd: "/no/existe",
    readFile: () => JSON.stringify({ version: "9.9.9" }),
  });

  assert.equal(version, "1.4.2");
});

test("resolveAppVersion cae a la version de tauri.conf.json cuando no hay entorno (F6)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "offline-app-version-"));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "src-tauri"), { recursive: true });
  writeFileSync(
    join(dir, "src-tauri", "tauri.conf.json"),
    JSON.stringify({ productName: "Mara POS", version: "1.0.0" }),
    "utf8",
  );

  assert.equal(resolveAppVersion({ env: {}, cwd: dir }), "1.0.0");
});

test("resolveAppVersion devuelve null si no hay entorno ni config legible (F6)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "offline-app-version-"));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(resolveAppVersion({ env: {}, cwd: dir }), null);

  mkdirSync(join(dir, "src-tauri"), { recursive: true });
  writeFileSync(join(dir, "src-tauri", "tauri.conf.json"), "{ roto", "utf8");

  assert.equal(
    resolveAppVersion({
      env: {},
      cwd: dir,
      readFile: () => "{ roto",
    }),
    null,
  );
});
