import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// S28/F1: la ventana del POS carga el sidecar por loopback
// (WebviewUrl::External("http://127.0.0.1:<puerto>")), que Tauri 2 considera un
// origen remoto. Sin una capability que cubra ese origen, los comandos del
// updater quedan denegados y el badge siempre dice "sin conexion".

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const capability = () => JSON.parse(leer("../../../src-tauri/capabilities/default.json"));

test("la capability del POS habilita solo el origen loopback del sidecar (S28)", () => {
  const cap = capability();

  assert.equal(cap.windows.includes("main"), true, "la ventana main tiene que estar cubierta");
  assert.equal(cap.local, true);
  assert.ok(cap.remote !== undefined && Array.isArray(cap.remote.urls), "falta el bloque remote");

  const urls = cap.remote.urls;
  assert.ok(urls.length > 0, "remote.urls no puede estar vacio");
  assert.ok(
    urls.some((url) => url === "http://127.0.0.1:*" || /^http:\/\/127\.0\.0\.1:\*(\/.*)?$/.test(url)),
    `remote.urls tiene que permitir http://127.0.0.1:<puerto>, llego ${JSON.stringify(urls)}`,
  );
  for (const url of urls) {
    assert.match(url, /^http:\/\/127\.0\.0\.1:/, `remote.urls no puede abrir otros orígenes: ${url}`);
  }
});

test("la capability conserva los permisos de updater y proceso (S28)", () => {
  const cap = capability();

  for (const permiso of ["core:default", "updater:default", "process:default"]) {
    assert.ok(cap.permissions.includes(permiso), `falta el permiso ${permiso}`);
  }
});

test("la capability otorga los comandos del updater al origen loopback (S28/F1)", () => {
  const cap = capability();

  // Tauri 2 solo permite comandos custom a un origen remoto si la capability
  // referencia permisos de app que los habiliten, ademas de cubrir la URL.
  for (const permiso of ["allow-update-check", "allow-update-gate", "allow-update-install"]) {
    assert.ok(cap.permissions.includes(permiso), `falta el permiso ${permiso} para los comandos del updater`);
  }

  assert.equal(cap.local, true);
  assert.ok(
    cap.remote.urls.includes("http://127.0.0.1:*"),
    "los permisos del updater tienen que cubrir el origen loopback del sidecar",
  );
});

test("el manifiesto de permisos del POS declara los comandos del updater (S28/F1)", () => {
  const toml = leer("../../../src-tauri/permissions/pos-desktop-commands.toml");

  for (const [permiso, comando] of [
    ["allow-update-check", "update_check"],
    ["allow-update-gate", "update_gate"],
    ["allow-update-install", "update_install"],
  ]) {
    const bloque = new RegExp(`identifier\\s*=\\s*"${permiso}"[\\s\\S]*?commands\\.allow\\s*=\\s*\\["${comando}"\\]`);
    assert.match(toml, bloque, `el permiso ${permiso} tiene que habilitar ${comando}`);
  }
});
