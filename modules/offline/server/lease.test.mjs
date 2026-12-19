import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { loadAgent } from "../lib/repos/agent-cache.ts";
import { CLOCK_TAMPERED_CODE, clearLease } from "../lib/repos/lease.ts";
import { loadLocalTerminal } from "../lib/repos/terminal.ts";
import { findByBarcode } from "../lib/repos/catalog.ts";
import { migrate } from "../lib/db/migrate.ts";
import { getMeta } from "../lib/repos/meta.ts";
import { canonicalLeasePayload } from "./lease-verify.ts";
import {
  APP_UPDATE_REQUIRED_CODE,
  leaseAllowsOffline,
  leaseGate,
  leaseAppVersionBlock,
  issueLease,
} from "./lease.ts";
import { readTraySnapshot } from "./status.ts";

// Reglas S3, S4, S6 y casos A1, A4, H1, H2 de `odd/tasks/pos-offline-desktop.md`:
// abrir caja exige internet y el lease firmado habilita el turno offline. Sin
// lease vigente y verificado no se vende sin red.
//
// S27/H1: cada chequeo local anota la hora mas alta vista y un contador
// monotono; un reloj que va hacia atras falla cerrado.
// S27/H2: el lease queda atado a la terminal y la farmacia local, y la clave
// publica sale de un ancla externa a la base cuando existe.

const TERMINAL = "TERM-1";
const FARMACIA = "F-1";

function parDeClaves() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });

  return { privateKey, publicKeyBase64: spki.subarray(spki.length - 32).toString("base64") };
}

function leaseFirmado(privateKey, overrides = {}) {
  const lease = {
    sesion_caja_id: "SES-1",
    caja_id: "CAJA-1",
    agent_id: "AGT-1",
    pharmacy_id: FARMACIA,
    terminal_id: TERMINAL,
    group_id: "G-1",
    issued_at: "2026-12-14T10:00:00Z",
    expires_at: "2026-12-14T22:00:00Z",
    max_offline_hours: 12,
    min_app_version: "1.0.0",
    allowed_offline_ops: ["venta", "cobro", "arqueo"],
    ...overrides,
  };

  const firma = sign(null, Buffer.from(canonicalLeasePayload(lease), "utf8"), privateKey);

  return { ...lease, signature: `ed25519:${firma.toString("base64")}` };
}

function forwarderFalso(pubkey, lease) {
  return {
    async forward(req) {
      if (req.url === "/admin/sesiones/lease-pubkey") {
        return { ok: true, status: 200, body: { algorithm: "ed25519", publicKey: pubkey } };
      }

      if (req.url.endsWith("/lease")) {
        return { ok: true, status: 200, body: lease };
      }

      return { ok: false, reason: "network", message: "sin red" };
    },
  };
}

function emitir(driver, forwarder, overrides = {}) {
  return issueLease(driver, forwarder, {
    sesionCajaId: "SES-1",
    terminalId: TERMINAL,
    now: "2026-12-14T10:00:00Z",
    headers: {},
    ...overrides,
  });
}

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-lease-"));
  const path = join(dir, "pos.db");
  const driver = await openSqliteDriver(path);
  migrate(driver);

  return {
    driver,
    dir,
    path,
    cerrar: () => {
      try {
        driver.close();
      } catch {
        // la prueba ya lo cerro
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Fija (o borra, con `undefined`) variables de entorno y las restaura al final. */
function conEntorno(t, cambios) {
  const previos = new Map();

  for (const [clave, valor] of Object.entries(cambios)) {
    previos.set(clave, process.env[clave]);

    if (valor === undefined) {
      delete process.env[clave];
    } else {
      process.env[clave] = valor;
    }
  }

  t.after(() => {
    for (const [clave, valor] of previos) {
      if (valor === undefined) {
        delete process.env[clave];
      } else {
        process.env[clave] = valor;
      }
    }
  });
}

/** Deja la copia editable de la base apuntando a otra clave publica. */
function envenenarPubkeyDeLaBase(driver, pubkey) {
  driver.run(
    "INSERT INTO meta (key, value) VALUES ('lease_pubkey', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [pubkey],
  );
}

test("abrir turno pide el lease, verifica la firma y lo guarda", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, lease));

    assert.equal(resultado.ok, true);
    assert.equal(resultado.lease.sesionCajaId, "SES-1");
    assert.equal(resultado.lease.expiresAt, "2026-12-14T22:00:00Z");
    assert.equal(resultado.lease.terminalId, TERMINAL);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);

    // H2: la identidad local queda persistida junto al lease.
    const local = loadLocalTerminal(driver);
    assert.equal(local.id, TERMINAL);
    assert.equal(local.pharmacyId, FARMACIA);
    assert.equal(local.hostname, hostname());
  } finally {
    cerrar();
  }
});

test("un lease manipulado no habilita ventas offline (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);
    const manipulado = { ...lease, max_offline_hours: 999 };

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, manipulado));

    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, "BAD_LEASE");
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), false);
  } finally {
    cerrar();
  }
});

test("sin lease no hay venta offline (A1)", async () => {
  const { driver, cerrar } = await base();

  try {
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), false);
  } finally {
    cerrar();
  }
});

test("un lease vencido corta las ventas offline (A4)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, lease));

    assert.equal(resultado.ok, true);
    // Despues del vencimiento, ya no habilita.
    assert.equal(leaseAllowsOffline(driver, "2026-12-15T00:00:00Z"), false);
  } finally {
    cerrar();
  }
});

// S22: al guardar el lease se descarga el catalogo con su TTL. Si la descarga
// falla, el turno se abre igual y el catalogo anterior queda intacto.
test("abrir turno descarga el catalogo y un fallo conserva el anterior (S22)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);
    const llamadas = [];

    const conCatalogo = {
      async forward(req) {
        llamadas.push(req.url);

        if (req.url === "/admin/sesiones/lease-pubkey") {
          return { ok: true, status: 200, body: { algorithm: "ed25519", publicKey: publicKeyBase64 } };
        }

        if (req.url.endsWith("/lease")) {
          return { ok: true, status: 200, body: lease };
        }

        if (req.url.startsWith("/admin/Pharmacy/F-1/medications/cursor")) {
          return {
            ok: true,
            status: 200,
            body: {
              medications: [
                {
                  barCode: "7590001",
                  name: "Amoxicilina 500 mg",
                  price: 6.17,
                  base_price: 5,
                  stock: 10,
                  lote: "L1",
                },
              ],
              next_cursor: null,
              has_more: false,
            },
          };
        }

        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const resultado = await emitir(driver, conCatalogo);

    assert.equal(resultado.ok, true);
    assert.ok(llamadas.some((url) => url.startsWith("/admin/Pharmacy/F-1/medications/cursor")));
    const fila = findByBarcode(driver, "7590001")[0];
    assert.notEqual(fila, undefined);
    assert.equal(fila.price, 617, "6.17 USD en centimos");
    assert.equal(fila.stockServer, 10);
    assert.equal(fila.ttlAt, "2026-12-14T10:05:00.000Z");

    const sinCatalogo = {
      async forward(req) {
        if (req.url === "/admin/sesiones/lease-pubkey") {
          return { ok: true, status: 200, body: { algorithm: "ed25519", publicKey: publicKeyBase64 } };
        }

        if (req.url.endsWith("/lease")) {
          return { ok: true, status: 200, body: lease };
        }

        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const reintento = await emitir(driver, sinCatalogo, { now: "2026-12-14T10:30:00Z" });

    assert.equal(reintento.ok, true, "el fallo del catalogo no bloquea el turno");
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    const conservada = findByBarcode(driver, "7590001")[0];
    assert.equal(conservada.stockServer, 10, "se conserva el catalogo anterior");
    assert.equal(conservada.ttlAt, "2026-12-14T10:05:00.000Z");
  } finally {
    cerrar();
  }
});

test("si el backend no responde no se emite ningun permiso", async () => {
  const { driver, cerrar } = await base();

  try {
    const caido = {
      async forward() {
        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const resultado = await emitir(driver, caido);

    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, "BACKEND");
  } finally {
    cerrar();
  }
});

// S18: el verificador PBKDF2 viaja firmado en el lease, se guarda en
// agent_cache.pin_hash del agente del turno y sobrevive al limpiar el lease:
// pertenece al agente/terminal, no a la vida de la licencia.
test("el verificador del PIN viaja firmado y se guarda en agent_cache (S18)", async () => {
  const { driver, cerrar } = await base();
  const verifier = "pbkdf2-sha256$210000$c2FsZC1kZS0xNi1ieXRlcw==$aGFzaC1kZS0zMi1ieXRlcy1wYXJhLXByb2Jhcg==";

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey, { agent_pin_verifier: verifier });

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, lease));

    assert.equal(resultado.ok, true);
    const agente = loadAgent(driver, "AGT-1");
    assert.notEqual(agente, null);
    assert.equal(agente.pinHash, verifier);

    clearLease(driver);
    assert.equal(loadAgent(driver, "AGT-1").pinHash, verifier);

    // Modificar el verificador después de firmar rompe la firma (H2).
    const firmado = leaseFirmado(privateKey, { agent_pin_verifier: verifier });
    const alterado = { ...firmado, agent_pin_verifier: verifier.replace("210000", "1") };
    const rechazado = await emitir(driver, forwarderFalso(publicKeyBase64, alterado));
    assert.equal(rechazado.ok, false);
    assert.equal(rechazado.code, "BAD_LEASE");
  } finally {
    cerrar();
  }
});

// D1/D2/S23: al emitir el lease se congela la tasa vigente en meta.rate para que
// todo el turno venda con ella aunque el POS reciba una tasa nueva. Un fallo de
// la consulta de tasa no bloquea la apertura del turno.
test("al emitir el lease se guarda la tasa congelada en meta.rate (D1, D2, S23)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);
    const llamadas = [];
    const forwarder = {
      async forward(req) {
        llamadas.push(req);
        if (req.url === "/admin/sesiones/lease-pubkey") {
          return { ok: true, status: 200, body: { algorithm: "ed25519", publicKey: publicKeyBase64 } };
        }
        if (req.url.endsWith("/lease")) {
          return { ok: true, status: 200, body: lease };
        }
        if (req.url === "/Rate") {
          return { ok: true, status: 200, body: { tipocambio: 42.75, fechavalor: "2026-12-14" } };
        }
        return { ok: false, reason: "network", message: "sin red" };
      },
    };

    const resultado = await emitir(driver, forwarder, {
      headers: { Authorization: "Bearer token-1" },
    });

    assert.equal(resultado.ok, true);
    assert.equal(getMeta(driver, "rate"), "42.75");
    const tasaCall = llamadas.find((req) => req.url === "/Rate");
    assert.notEqual(tasaCall, undefined);
    assert.equal(tasaCall.method, "GET");
    assert.deepEqual(tasaCall.data, { Moneda: "USD", Fechavalor: "2026-12-14" });

    // Reintento donde /Rate falla: conserva la tasa ya congelada y no bloquea.
    const sinTasa = {
      async forward(req) {
        if (req.url === "/admin/sesiones/lease-pubkey") {
          return { ok: true, status: 200, body: { algorithm: "ed25519", publicKey: publicKeyBase64 } };
        }
        if (req.url.endsWith("/lease")) {
          return { ok: true, status: 200, body: lease };
        }
        return { ok: false, reason: "network", message: "sin red" };
      },
    };
    const reintento = await emitir(driver, sinTasa, { now: "2026-12-14T10:30:00Z" });
    assert.equal(reintento.ok, true);
    assert.equal(getMeta(driver, "rate"), "42.75");
  } finally {
    cerrar();
  }
});

/* ------------------------------------------------------------------ */
/* H1 (S27): reloj manipulado                                          */
/* ------------------------------------------------------------------ */

test("un reloj atrasado antes de issued_at falla cerrado (H1)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);

    const gate = leaseGate(driver, "2026-12-14T09:00:00Z");

    assert.equal(gate.ok, false);
    assert.equal(gate.code, CLOCK_TAMPERED_CODE);
    assert.match(gate.message, /reloj del equipo manipulado/i);
    assert.match(gate.message, /hora inválida/i);
    assert.match(gate.message, /turno nuevo con internet/i);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T09:00:00Z"), false);
  } finally {
    cerrar();
  }
});

test("un reloj atrasado despues de un uso valido falla cerrado (H1)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);

    // Aunque el reloj vuelva a una hora que el lease todavia no prohibia, la
    // marca de la ultima hora vista ya la paso: es manipulacion.
    const gate = leaseGate(driver, "2026-12-14T10:30:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, CLOCK_TAMPERED_CODE);

    assert.equal(leaseAllowsOffline(driver, "2026-12-14T09:00:00Z"), false);
    // La marca no retrocede: el turno sigue bloqueado en el atraso.
    const sigue = leaseGate(driver, "2026-12-14T10:45:00Z");
    assert.equal(sigue.ok, false);
    assert.equal(sigue.code, CLOCK_TAMPERED_CODE);
  } finally {
    cerrar();
  }
});

test("un reloj adelantado no estira el lease y despues bloquea el atraso (H1)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);

    // Adelantarlo hasta el borde sigue dentro de la licencia...
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T21:59:00Z"), true);
    // ...y pasarlo la vence: el reloj adelantado no estira nada.
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T22:00:00Z"), false);

    // Y volver atras despues de haber estado adelantado queda bloqueado.
    const gate = leaseGate(driver, "2026-12-14T12:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, CLOCK_TAMPERED_CODE);
  } finally {
    cerrar();
  }
});

test("el contador monotono y la marca sobreviven al reinicio (H1)", async () => {
  const { driver, path, cerrar } = await base();
  let reabierto = null;

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);

    const antes = driver.get(
      "SELECT clock_checks AS c, highest_time_seen AS h FROM session_lease WHERE sesion_caja_id = 'SES-1'",
    );
    assert.ok(antes.c >= 1, "cada chequeo local tiene que anotarse en el contador");
    assert.equal(antes.h, "2026-12-14T11:00:00.000Z");

    driver.close();
    reabierto = await openSqliteDriver(path);
    migrate(reabierto);

    // La marca y el contador estaban en la base, no en memoria.
    assert.equal(leaseAllowsOffline(reabierto, "2026-12-14T11:30:00Z"), true);
    const gate = leaseGate(reabierto, "2026-12-14T10:30:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, CLOCK_TAMPERED_CODE);

    const despues = reabierto.get(
      "SELECT clock_checks AS c, highest_time_seen AS h FROM session_lease WHERE sesion_caja_id = 'SES-1'",
    );
    assert.ok(despues.c > antes.c, "el contador monotono tiene que seguir subiendo tras el reinicio");
    assert.equal(despues.h, "2026-12-14T11:30:00.000Z");
  } finally {
    if (reabierto !== null) {
      try {
        reabierto.close();
      } catch {
        // ya estaba cerrado
      }
    }
    cerrar();
  }
});

test("abrir un turno nuevo con internet recupera el reloj (H1)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );
    assert.equal(leaseGate(driver, "2026-12-14T09:00:00Z").code, CLOCK_TAMPERED_CODE);

    // Salida documentada: turno nuevo emitido con internet y hora del backend.
    const nuevo = leaseFirmado(privateKey, {
      issued_at: "2026-12-14T12:00:00Z",
      expires_at: "2026-12-15T00:00:00Z",
    });
    const reabierto = await emitir(driver, forwarderFalso(publicKeyBase64, nuevo), {
      now: "2026-12-14T12:00:00Z",
    });

    assert.equal(reabierto.ok, true);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T12:05:00Z"), true);
  } finally {
    cerrar();
  }
});

/* ------------------------------------------------------------------ */
/* H2 (S27): atado a terminal y farmacia                               */
/* ------------------------------------------------------------------ */

test("un lease de otra terminal no habilita (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    // Otra terminal local (otro id configurado).
    driver.run("UPDATE terminal SET id = 'TERM-2'");

    const gate = leaseGate(driver, "2026-12-14T11:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_TERMINAL_MISMATCH");
    assert.match(gate.message, /otra terminal/i);
    assert.match(gate.message, /turno nuevo con internet/i);
  } finally {
    cerrar();
  }
});

test("una base copiada a otra maquina no verifica el lease (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    // La base viaja a otra PC: el nombre del equipo ya no es el de la apertura.
    driver.run("UPDATE terminal SET hostname = 'OTRA-PC'");

    const gate = leaseGate(driver, "2026-12-14T11:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_TERMINAL_MISMATCH");
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), false);
  } finally {
    cerrar();
  }
});

test("un lease de otra farmacia no habilita (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    driver.run("UPDATE terminal SET pharmacy_id = 'F-2'");

    const gate = leaseGate(driver, "2026-12-14T11:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_PHARMACY_MISMATCH");
    assert.match(gate.message, /otra farmacia/i);
    assert.match(gate.message, /turno nuevo con internet/i);
  } finally {
    cerrar();
  }
});

test("sin terminal local registrada el lease no verifica (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    driver.run("DELETE FROM terminal");

    const gate = leaseGate(driver, "2026-12-14T11:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_TERMINAL_MISMATCH");
  } finally {
    cerrar();
  }
});

test("un lease sin terminal_id firmado no se emite (H2)", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const sinTerminal = leaseFirmado(privateKey, { terminal_id: "" });

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, sinTerminal));

    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, "BAD_LEASE");
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), false);
  } finally {
    cerrar();
  }
});

/* ------------------------------------------------------------------ */
/* H2 (S27): ancla externa de la clave publica                         */
/* ------------------------------------------------------------------ */

test("la clave publica del entorno manda sobre la copia editable de la base (H2)", async (t) => {
  const { driver, cerrar } = await base();

  conEntorno(t, { MARA_POS_LEASE_PUBKEY: undefined });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const otra = parDeClaves();

    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    // Un atacante cambia la clave publica en la base editable.
    envenenarPubkeyDeLaBase(driver, otra.publicKeyBase64);

    // El ancla externa (entorno del sidecar) manda: el lease sigue verificando.
    process.env.MARA_POS_LEASE_PUBKEY = publicKeyBase64;
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    assert.deepEqual(readTraySnapshot(driver).leaseTrust, { source: "env", degraded: false });

    // Una clave externa que no corresponde no verifica: falla cerrado.
    process.env.MARA_POS_LEASE_PUBKEY = otra.publicKeyBase64;
    const gate = leaseGate(driver, "2026-12-14T11:05:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_INVALID");
  } finally {
    cerrar();
  }
});

test("el archivo junto a la base es ancla externa de la clave publica (H2)", async (t) => {
  const { driver, dir, path, cerrar } = await base();

  conEntorno(t, { MARA_POS_LEASE_PUBKEY: undefined, OFFLINE_DB_PATH: path });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const otra = parDeClaves();

    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    envenenarPubkeyDeLaBase(driver, otra.publicKeyBase64);
    writeFileSync(join(dir, "lease-pubkey.txt"), `${publicKeyBase64}\n`, "utf8");

    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    assert.deepEqual(readTraySnapshot(driver).leaseTrust, { source: "file", degraded: false });
  } finally {
    cerrar();
  }
});

test("sin ancla externa se usa la clave de la base y el snapshot lo marca degradado (H2)", async (t) => {
  const { driver, dir, path, cerrar } = await base();

  conEntorno(t, { MARA_POS_LEASE_PUBKEY: undefined, OFFLINE_DB_PATH: path });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();

    assert.equal(
      (await emitir(driver, forwarderFalso(publicKeyBase64, leaseFirmado(privateKey)))).ok,
      true,
    );

    // Sin variables ni archivo: cae a la copia editable de la base.
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    assert.deepEqual(readTraySnapshot(driver).leaseTrust, { source: "db", degraded: true });
  } finally {
    cerrar();
  }
});

/* ------------------------------------------------------------------ */
/* F6 (S28): min_app_version del lease corta la terminal vieja         */
/* ------------------------------------------------------------------ */

test("un lease que exige una version mayor corta las ventas offline (F6)", async (t) => {
  const { driver, cerrar } = await base();

  conEntorno(t, { MARA_POS_APP_VERSION: "1.0.0", MARA_POS_LEASE_PUBKEY: undefined });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey, { min_app_version: "2.0.0" });

    const resultado = await emitir(driver, forwarderFalso(publicKeyBase64, lease));

    // La firma es valida, pero la aplicacion es anterior al minimo exigido: la
    // apertura se rechaza con el motivo explicito y el lease queda como traza.
    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, APP_UPDATE_REQUIRED_CODE);
    assert.match(resultado.message, /actualiza la aplicación/i);
    assert.match(resultado.message, /2\.0\.0/);
    assert.match(resultado.message, /1\.0\.0/);

    const gate = leaseGate(driver, "2026-12-14T11:00:00Z");

    assert.equal(gate.ok, false);
    assert.equal(gate.code, APP_UPDATE_REQUIRED_CODE);
    assert.match(gate.message, /actualiza la aplicación/i);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), false);

    const bloqueo = leaseAppVersionBlock(driver);
    assert.notEqual(bloqueo, null);
    assert.equal(bloqueo.requiredVersion, "2.0.0");
    assert.equal(bloqueo.currentVersion, "1.0.0");
    assert.deepEqual(readTraySnapshot(driver).appVersionBlock, bloqueo);
  } finally {
    cerrar();
  }
});

test("con la version exigida o superior el turno sigue operando (F6)", async (t) => {
  const { driver, cerrar } = await base();

  conEntorno(t, { MARA_POS_APP_VERSION: "1.4.0", MARA_POS_LEASE_PUBKEY: undefined });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey, { min_app_version: "1.0.0" });

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    assert.equal(leaseAppVersionBlock(driver), null);
    assert.equal(readTraySnapshot(driver).appVersionBlock, null);
  } finally {
    cerrar();
  }
});

test("un lease sin min_app_version no bloquea por version (F6)", async (t) => {
  const { driver, cerrar } = await base();

  conEntorno(t, { MARA_POS_APP_VERSION: "1.0.0", MARA_POS_LEASE_PUBKEY: undefined });

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey, { min_app_version: "" });

    assert.equal((await emitir(driver, forwarderFalso(publicKeyBase64, lease))).ok, true);
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
    assert.equal(leaseAppVersionBlock(driver), null);
  } finally {
    cerrar();
  }
});

// S1/H2: la fila session_lease es la que decide vencimiento y horas offline.
// Editar expires_at o max_offline_hours en la base no puede extender un lease
// cuya firma cubre otros valores: la fila tiene que coincidir con el payload
// firmado.
test("editar expires_at o max_offline_hours en session_lease invalida el lease (S1)", async (t) => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);
    const res = await emitir(driver, forwarderFalso(publicKeyBase64, lease));
    assert.equal(res.ok, true);
    assert.equal(leaseGate(driver, "2026-12-14T12:00:00Z").ok, true);

    driver.run(
      "UPDATE session_lease SET expires_at = '2099-01-01T00:00:00.000Z', max_offline_hours = 999999 WHERE sesion_caja_id = 'SES-1'",
    );

    const gate = leaseGate(driver, "2027-01-01T00:00:00Z");
    assert.equal(gate.ok, false);
    assert.equal(gate.code, "LEASE_INVALID");
  } finally {
    cerrar();
  }
});

