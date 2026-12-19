import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./driver.ts";
import { migrate } from "./migrate.ts";
import { setMeta, getMeta } from "../repos/meta.ts";
import { createLocalOrder, getLocalOrder } from "../repos/orders.ts";
import { openField } from "./field-crypto.ts";

function base(t, nombre) {
  const dir = mkdtempSync(join(tmpdir(), "offline-crypto-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, nombre) };
}

test("H3: los campos sensibles se guardan cifrados y una base copiada sin clave no se lee", async (t) => {
  const origen = base(t, "pos.db");
  const driver = await openSqliteDriver(origen.path);
  migrate(driver);
  setMeta(driver, "agent_token", "token-super-secreto");
  createLocalOrder(driver, {
    id: "ORD-1",
    sesionCajaId: "ses-1",
    agentId: "agent-1",
    total: 100,
    currency: "USD",
    rate: "1",
    items: [],
    payments: [],
    status: "pending",
    payload: { client: { name: "Cliente Confidencial", documento: "V-12345678" } },
    createdAt: "2026-01-01T10:00:00.000Z",
  });

  const rawMeta = driver.get("SELECT value FROM meta WHERE key = 'agent_token'");
  assert.ok(rawMeta.value.startsWith("enc:v1:"), "el token no queda en claro");
  const rawOrder = driver.get("SELECT payload_json AS p FROM order_local WHERE id = 'ORD-1'");
  assert.ok(rawOrder.p.startsWith("enc:v1:"), "el payload de la orden no queda en claro");
  assert.equal(getMeta(driver, "agent_token"), "token-super-secreto");
  assert.equal(getLocalOrder(driver, "ORD-1").payload.client.name, "Cliente Confidencial");
  driver.close();

  // Copia de pos.db sola, sin el archivo .key, a otra carpeta/maquina.
  const copia = base(t, "pos.db");
  copyFileSync(origen.path, copia.path);
  const driverCopia = await openSqliteDriver(copia.path);
  assert.throws(() => getMeta(driverCopia, "agent_token"), /descifrar/);
  assert.throws(() => getLocalOrder(driverCopia, "ORD-1"), /descifrar/);
  driverCopia.close();

  // El archivo de la base no contiene el dato en claro.
  const bytes = readFileSync(origen.path).toString("latin1");
  assert.equal(bytes.includes("Cliente Confidencial"), false);
  assert.equal(bytes.includes("token-super-secreto"), false);
});

test("H3: los datos legados en claro siguen leyendose y se cifran al reescribirse", async (t) => {
  const origen = base(t, "pos.db");
  const driver = await openSqliteDriver(origen.path);
  migrate(driver);
  driver.run(
    "INSERT INTO meta (key, value) VALUES ('legacy_key', 'valor-en-claro') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  assert.equal(getMeta(driver, "legacy_key"), "valor-en-claro");
  setMeta(driver, "legacy_key", "valor-nuevo");
  const raw = driver.get("SELECT value FROM meta WHERE key = 'legacy_key'");
  assert.equal(raw.value.startsWith("enc:v1:"), true);
  assert.equal(getMeta(driver, "legacy_key"), "valor-nuevo");
  driver.close();
});
