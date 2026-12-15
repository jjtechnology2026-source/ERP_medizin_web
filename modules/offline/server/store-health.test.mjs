import test from "node:test";
import assert from "node:assert/strict";
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { latestSchemaVersion, migrate } from "../lib/db/migrate.ts";
import { DISK_FULL_CODE, DISK_FULL_MESSAGE, OFFLINE_DISK_MIN_FREE_MB_ENV } from "../lib/db/disk.ts";
import { upsertProducts } from "../lib/repos/catalog.ts";
import { saveLease } from "../lib/repos/lease.ts";
import { setMeta } from "../lib/repos/meta.ts";
import { handleOfflineRequest } from "./dispatch.ts";
import { readTraySnapshot } from "./status.ts";
import {
  OFFLINE_DB_PATH_ENV,
  checkWriteAllowed,
  getOfflineDriver,
  offlineReadOnly,
  resetOfflineStoreForTests,
} from "./store.ts";

// Salud de la base al arrancar (casos B7 y B8 de `odd/tasks/pos-offline-desktop.md`).
//
// B7: `PRAGMA integrity_check` corre al abrir la base. Si falla, el POS entra en
// modo solo lectura: toda escritura se rechaza con codigo y mensaje, el snapshot
// de estado expone el motivo y las lecturas siguen disponibles para exportar el
// turno.
// B8: antes de cobrar se mira el espacio libre de la carpeta de la base; si no
// alcanza, la venta se rechaza con DISK_FULL.

const NOW = "2026-01-01T10:00:00.000Z";
const AGENT = { id: "agente-1", pharmacyId: "farm-1" };

function leaseAbierto(overrides = {}) {
  return {
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agentId: "agente-1",
    pharmacyId: "farm-1",
    serieFiscal: "00",
    openedAt: "2026-01-01T09:00:00.000Z",
    expiresAt: "2026-01-01T17:00:00.000Z",
    maxOfflineHours: 8,
    signature: "firma-de-prueba",
    status: "open",
    saldoTeoricoApertura: 0,
    serverTimeSeen: "2026-01-01T09:00:00.000Z",
    ...overrides,
  };
}

function producto(productId, barCode, lote, stockServer) {
  return {
    productId,
    pharmacyId: "farm-1",
    lote,
    barCode,
    name: `Producto ${productId}`,
    price: 617,
    basePrice: 500,
    stockServer,
    syncedAt: "2026-01-01T09:00:00.000Z",
    ttlAt: "2026-01-01T09:05:00.000Z",
  };
}

function modeloOrden(overrides = {}) {
  return {
    date: "2026-01-01T09:59:00.000Z",
    id: "ORD-0001",
    idAgent: "agente-1",
    idPharmacy: "farm-1",
    medications: [
      { barCode: "7590001", name: "Amoxicilina 500 mg", price: 6.17, quantity: 2, lote: "L1", vat: 0 },
    ],
    totalreal: 12.34,
    totalsystem: 12.34,
    rate: 36.5,
    payments: [{ method: "cash", amount: 12.34, currency: "USD" }],
    client: { documento: "V-12345678", name: "Cliente Prueba" },
    saleStatus: "Completed",
    saleType: "Local",
    ...overrides,
  };
}

function pedido(driver, overrides = {}) {
  return {
    driver,
    agent: AGENT,
    now: NOW,
    method: "POST",
    params: {},
    body: null,
    ...overrides,
  };
}

/** Estado de las tablas que una escritura rechazada no debe tocar. */
function estadoBase(driver) {
  return {
    ordenes: driver.get("SELECT count(*) AS total FROM order_local").total,
    outbox: driver.get("SELECT count(*) AS total FROM outbox").total,
    stock: driver.get("SELECT count(*) AS total FROM stock_movement_local").total,
    caja: driver.get("SELECT count(*) AS total FROM cash_movement_local").total,
    intenciones: driver.get("SELECT count(*) AS total FROM sale_intent").total,
  };
}

async function directorio(t) {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-store-health-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function conRuta(t, path) {
  const previo = process.env[OFFLINE_DB_PATH_ENV];
  process.env[OFFLINE_DB_PATH_ENV] = path;

  t.after(() => {
    resetOfflineStoreForTests();

    if (previo === undefined) {
      delete process.env[OFFLINE_DB_PATH_ENV];
    } else {
      process.env[OFFLINE_DB_PATH_ENV] = previo;
    }
  });
}

/** Crea una base sana con turno, catalogo y tasa, y la cierra. */
async function baseSana(path) {
  const driver = await openSqliteDriver(path);
  migrate(driver);
  saveLease(driver, leaseAbierto());
  upsertProducts(driver, [producto("prod-1", "7590001", "L1", 10)]);
  setMeta(driver, "rate", "36.5");
  driver.close();
}

/**
 * Corrompe el final del archivo: la ultima tabla es de ruido, asi que la base
 * falla `integrity_check` pero las tablas del turno siguen siendo legibles (es
 * justo el caso B7: se puede exportar, no se puede escribir).
 */
async function corromperFinal(path) {
  const driver = await openSqliteDriver(path);
  driver.exec("CREATE TABLE zz_ruido (id INTEGER PRIMARY KEY, blob TEXT)");
  for (let i = 0; i < 60; i += 1) {
    driver.run("INSERT INTO zz_ruido (blob) VALUES (?)", ["A".repeat(2000)]);
  }
  driver.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  driver.close();

  const size = statSync(path).size;
  const fd = openSync(path, "r+");
  writeSync(fd, Buffer.alloc(2048, 0xff), 0, 2048, size - 4096 + 100);
  closeSync(fd);
}

// B7: la base corrupta no tira el arranque; deja la terminal en solo lectura con
// el motivo visible.
test("una base corrupta deja la terminal en solo lectura y el snapshot lo expone (B7)", async (t) => {
  const dir = await directorio(t);
  const path = join(dir, "pos.db");
  await baseSana(path);
  await corromperFinal(path);
  conRuta(t, path);

  const driver = await getOfflineDriver();

  const soloLectura = offlineReadOnly();
  assert.notEqual(soloLectura, null, "el arranque detecta la base danada");
  assert.equal(soloLectura.code, "LOCAL_DB_READ_ONLY");
  assert.match(soloLectura.message, /solo lectura/i);
  assert.match(soloLectura.message, /exportar/i);
  assert.ok(soloLectura.details.length > 0, "el detalle del integrity_check viaja en el motivo");

  const snapshot = readTraySnapshot(driver);
  assert.equal(snapshot.readOnly.code, "LOCAL_DB_READ_ONLY");
  assert.equal(snapshot.readOnly.message, soloLectura.message);

  assert.deepEqual({ ...checkWriteAllowed() }, {
    status: 423,
    code: "LOCAL_DB_READ_ONLY",
    message: soloLectura.message,
  });
});

// B7: en solo lectura toda escritura se rechaza con codigo y mensaje, y la base
// queda exactamente igual.
test("en solo lectura las escrituras se rechazan con codigo y no tocan la base (B7)", async (t) => {
  const dir = await directorio(t);
  const path = join(dir, "pos.db");
  await baseSana(path);
  await corromperFinal(path);
  conRuta(t, path);

  const driver = await getOfflineDriver();
  const antes = estadoBase(driver);
  const soloLectura = offlineReadOnly();

  const venta = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [modeloOrden()],
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(venta.status, 423);
  assert.deepEqual(venta.body, {
    success: false,
    offline: true,
    code: "LOCAL_DB_READ_ONLY",
    message: soloLectura.message,
  });

  const transaccion = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/transacciones",
      body: {
        sesion_caja_id: "ses-1",
        tipo: "gasto",
        metodo: "cash",
        moneda: "USD",
        monto_original: 5,
        tasa: "36.5",
      },
    }),
  );
  assert.equal(transaccion.status, 423);
  assert.equal(transaccion.body.code, "LOCAL_DB_READ_ONLY");

  const intencion = await handleOfflineRequest(
    pedido(driver, { path: "/offline/sale-intent", body: { orderId: "ORD-0001" } }),
  );
  assert.equal(intencion.status, 423);
  assert.equal(intencion.body.code, "LOCAL_DB_READ_ONLY");

  assert.deepEqual(estadoBase(driver), antes, "ninguna escritura rechazada dejo rastro");
});

// B7: las lecturas siguen funcionando para poder exportar/consultar el turno.
test("en solo lectura las lecturas del turno siguen respondiendo (B7)", async (t) => {
  const dir = await directorio(t);
  const path = join(dir, "pos.db");
  await baseSana(path);
  await corromperFinal(path);
  conRuta(t, path);

  const driver = await getOfflineDriver();

  const sesion = await handleOfflineRequest(
    pedido(driver, { path: "/admin/sesiones/activa", method: "GET" }),
  );
  assert.equal(sesion.status, 200);
  assert.equal(sesion.body.data.sesion.id, "ses-1");

  const catalogo = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/pharmacy/farm-1/medications/cursor",
      method: "GET",
      params: { barCode: "7590001" },
    }),
  );
  assert.equal(catalogo.status, 200);
  assert.equal(catalogo.body.medications.length, 1);
  assert.equal(catalogo.body.medications[0].productId, "prod-1");

  const tasa = await handleOfflineRequest(pedido(driver, { path: "/Rate", method: "GET" }));
  assert.equal(tasa.status, 200);
  assert.equal(tasa.body.tipocambio, 36.5);
});

// B8: antes de cobrar se mira el espacio libre de la carpeta de la base; si no
// alcanza, la venta no se cobra y el motivo es DISK_FULL.
test("sin espacio libre suficiente la venta se rechaza con DISK_FULL (B8)", async (t) => {
  const dir = await directorio(t);
  const path = join(dir, "pos.db");
  await baseSana(path);
  conRuta(t, path);

  const previo = process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];
  t.after(() => {
    if (previo === undefined) {
      delete process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];
    } else {
      process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = previo;
    }
  });

  const driver = await getOfflineDriver();
  const antes = estadoBase(driver);

  // Un umbral imposible simula el disco lleno sin llenar el disco de la maquina.
  process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = "1048576";

  const rechazo = checkWriteAllowed();
  assert.deepEqual({ ...rechazo }, {
    status: 507,
    code: DISK_FULL_CODE,
    message: DISK_FULL_MESSAGE,
  });

  const venta = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [modeloOrden()],
      params: { sesion_caja_id: "ses-1" },
    }),
  );

  assert.equal(venta.status, 507);
  assert.deepEqual(venta.body, {
    success: false,
    offline: true,
    code: "DISK_FULL",
    message: DISK_FULL_MESSAGE,
  });
  assert.deepEqual(estadoBase(driver), antes, "la venta rechazada no deja nada a medias");

  // Con espacio de nuevo, la misma venta se cobra: no se perdio el carrito.
  delete process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];
  const reintento = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [modeloOrden()],
      params: { sesion_caja_id: "ses-1" },
    }),
  );
  assert.equal(reintento.status, 201);
});

// PRESERVE: una base sana arranca sin modo solo lectura y acepta escrituras.
test("una base sana arranca escribible y sin aviso de solo lectura", async (t) => {
  const dir = await directorio(t);
  const path = join(dir, "pos.db");
  await baseSana(path);
  conRuta(t, path);

  const driver = await getOfflineDriver();

  assert.equal(offlineReadOnly(), null);
  assert.equal(checkWriteAllowed(), null);
  assert.equal(readTraySnapshot(driver).readOnly, null);

  const venta = await handleOfflineRequest(
    pedido(driver, {
      path: "/admin/Orders/insertorder",
      body: [modeloOrden()],
      params: { sesion_caja_id: "ses-1" },
    }),
  );
  assert.equal(venta.status, 201);
  const version = driver.get("SELECT value FROM meta WHERE key = 'schema_version'");
  assert.equal(version.value, String(latestSchemaVersion()));
});
