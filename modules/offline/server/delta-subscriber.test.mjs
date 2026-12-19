import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { migrate } from "../lib/db/migrate.ts";
import { effectiveStock } from "../lib/repos/catalog.ts";
import { attachDeltaSubscriber, ensureDeltaSubscriber, stopDeltaSubscriber } from "./delta-subscriber.ts";

// Regla S5 y casos E3, E4 de `odd/tasks/pos-offline-desktop.md`: el suscriptor
// aplica el delta al cache local, ignora lo que no entiende y un broker caido
// no afecta la caja.

function clienteFalso() {
  const handlers = {};
  const suscritos = [];
  return {
    handlers,
    suscritos,
    ended: false,
    on(event, handler) {
      handlers[event] = handler;
    },
    subscribe(topic) {
      suscritos.push(topic);
    },
    end() {
      this.ended = true;
    },
  };
}

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-sub-"));
  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);
  driver.run(
    `INSERT INTO product_cache
       (product_id, pharmacy_id, lote, bar_code, name, price, base_price, stock_server, stock_server_at, synced_at, ttl_at)
     VALUES ('P-1', 'F-1', 'L-1', '750', 'Paracetamol', 100, 80, 10, '2026-12-14T09:00:00Z', '2026-12-14T09:00:00Z', '2026-12-14T14:00:00Z')`,
  );

  return {
    driver,
    cerrar: () => {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("se suscribe al topico de su farmacia (E3)", async () => {
  const { driver, cerrar } = await base();

  try {
    const cliente = clienteFalso();
    const sub = attachDeltaSubscriber(driver, cliente, { url: "wss://x", pharmacyId: "F-1" });

    assert.equal(sub.topic, "inventory/delta/F-1");
    assert.deepEqual(cliente.suscritos, ["inventory/delta/F-1"]);
  } finally {
    cerrar();
  }
});

test("un delta que llega actualiza el stock del cache y el efectivo baja (E3)", async () => {
  const { driver, cerrar } = await base();

  try {
    const cliente = clienteFalso();
    attachDeltaSubscriber(driver, cliente, { url: "wss://x", pharmacyId: "F-1" });

    cliente.handlers.message(
      "inventory/delta/F-1",
      Buffer.from(
        JSON.stringify({
          product_id: "P-1",
          lote: "L-1",
          delta: -2,
          stock_after: 8,
          origen: "Venta",
          ts: "2026-12-14T10:00:00Z",
        }),
      ),
    );

    const fila = driver.get("SELECT stock_server FROM product_cache WHERE product_id = 'P-1'");
    assert.equal(fila.stock_server, 8);
    assert.equal(effectiveStock(driver, "P-1", "L-1"), 8);
  } finally {
    cerrar();
  }
});

test("un mensaje basura no rompe ni escribe stock", async () => {
  const { driver, cerrar } = await base();

  try {
    const cliente = clienteFalso();
    attachDeltaSubscriber(driver, cliente, { url: "wss://x", pharmacyId: "F-1" });

    cliente.handlers.message("inventory/delta/F-1", Buffer.from("no es json"));
    cliente.handlers.message("inventory/delta/F-1", Buffer.from(JSON.stringify({ product_id: "P-1" })));

    const fila = driver.get("SELECT stock_server FROM product_cache WHERE product_id = 'P-1'");
    assert.equal(fila.stock_server, 10);
  } finally {
    cerrar();
  }
});

test("un error del broker no tira la caja y se puede cortar (E4)", async () => {
  const { driver, cerrar } = await base();

  try {
    const cliente = clienteFalso();
    const sub = attachDeltaSubscriber(driver, cliente, { url: "wss://x", pharmacyId: "F-1" });

    assert.equal(typeof cliente.handlers.error, "function");
    assert.doesNotThrow(() => cliente.handlers.error(new Error("broker caido")));

    sub.stop();
    assert.equal(cliente.ended, true);
  } finally {
    cerrar();
  }
});

// S1/S22: abrir turno en otra farmacia tiene que resuscribir el topico nuevo, no
// quedar pegado al primero.
test("ensureDeltaSubscriber cambia de farmacia cortando el suscriptor anterior", async (t) => {
  const { driver, cerrar } = await base();
  const prevUrl = process.env.MQTT_URL;
  process.env.MQTT_URL = "mqtt://127.0.0.1:1";
  t.after(() => {
    if (prevUrl === undefined) delete process.env.MQTT_URL;
    else process.env.MQTT_URL = prevUrl;
    stopDeltaSubscriber();
  });

  const arranques = [];
  let detenido = false;
  const starter = async (_driver, config) => {
    arranques.push(config.pharmacyId);
    return {
      topic: `inventory/delta/${config.pharmacyId}`,
      stop() {
        detenido = true;
      },
      isConnected: () => false,
    };
  };

  try {
    assert.equal(await ensureDeltaSubscriber(driver, "F-1", starter), true);
    assert.equal(await ensureDeltaSubscriber(driver, "F-1", starter), true);
    assert.deepEqual(arranques, ["F-1"]);

    assert.equal(await ensureDeltaSubscriber(driver, "F-2", starter), true);
    assert.equal(detenido, true, "el suscriptor de F-1 se corta al cambiar de farmacia");
    assert.deepEqual(arranques, ["F-1", "F-2"]);
  } finally {
    cerrar();
  }
});

