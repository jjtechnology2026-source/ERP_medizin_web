import test from "node:test";
import assert from "node:assert/strict";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OFFLINE_DB_PATH_ENV, getOfflineDriver } from "./store.ts";
import { latestSchemaVersion } from "../lib/db/migrate.ts";

// Apertura de la base local del sidecar (S7, S8 / casos B1, B9, F4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Se prueba lo que aporta esta capa: la configuracion explicita (sin ruta no hay
// modo offline, y se dice), la memoizacion (un solo escritor, §4.2) y que la base
// que se entrega ya esta migrada.
//
// El estado vive fuera del worktree (`mkdtemp` en el directorio temporal del
// sistema) y la prueba lo borra al terminar.

// El primer caso tiene que correr con la memoizacion vacia: es el unico momento en
// que `getOfflineDriver` puede fallar por configuracion.
test("sin OFFLINE_DB_PATH el modo offline falla con un mensaje claro", async () => {
  const previo = process.env[OFFLINE_DB_PATH_ENV];
  delete process.env[OFFLINE_DB_PATH_ENV];

  try {
    await assert.rejects(
      () => getOfflineDriver(),
      new RegExp(OFFLINE_DB_PATH_ENV),
      "el error tiene que nombrar la variable que falta",
    );
  } finally {
    if (previo !== undefined) {
      process.env[OFFLINE_DB_PATH_ENV] = previo;
    }
  }
});

test("abre la base una sola vez y la entrega ya migrada (B9, F4)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-store-"));
  const previo = process.env[OFFLINE_DB_PATH_ENV];

  process.env[OFFLINE_DB_PATH_ENV] = join(dir, "pos.db");

  t.after(async () => {
    if (previo === undefined) {
      delete process.env[OFFLINE_DB_PATH_ENV];
    } else {
      process.env[OFFLINE_DB_PATH_ENV] = previo;
    }

    await rm(dir, { recursive: true, force: true });
  });

  const primera = await getOfflineDriver();
  const segunda = await getOfflineDriver();

  assert.equal(segunda, primera, "el sidecar abre la base una sola vez por proceso");

  const version = primera.get("SELECT value FROM meta WHERE key = 'schema_version'");
  assert.equal(version.value, String(latestSchemaVersion()), "migrate corre en la apertura");

  // La base sirve para operar: el schema inicial ya tiene las tablas del turno.
  const tablas = primera
    .all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((fila) => fila.name);
  assert.ok(tablas.includes("order_local"));
  assert.ok(tablas.includes("outbox"));
});
