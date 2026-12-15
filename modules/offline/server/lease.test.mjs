import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "../lib/db/driver.ts";
import { loadAgent } from "../lib/repos/agent-cache.ts";
import { clearLease } from "../lib/repos/lease.ts";
import { findByBarcode } from "../lib/repos/catalog.ts";
import { migrate } from "../lib/db/migrate.ts";
import { getMeta } from "../lib/repos/meta.ts";
import { canonicalLeasePayload } from "./lease-verify.ts";
import { issueLease, leaseAllowsOffline } from "./lease.ts";

// Reglas S3, S4, S6 y casos A1, A4, H1, H2 de `odd/tasks/pos-offline-desktop.md`:
// abrir caja exige internet y el lease firmado habilita el turno offline. Sin
// lease vigente y verificado no se vende sin red.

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
    pharmacy_id: "F-1",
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

async function base() {
  const dir = mkdtempSync(join(tmpdir(), "offline-lease-"));
  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);

  return {
    driver,
    cerrar: () => {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("abrir turno pide el lease, verifica la firma y lo guarda", async () => {
  const { driver, cerrar } = await base();

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey);

    const resultado = await issueLease(driver, forwarderFalso(publicKeyBase64, lease), {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

    assert.equal(resultado.ok, true);
    assert.equal(resultado.lease.sesionCajaId, "SES-1");
    assert.equal(resultado.lease.expiresAt, "2026-12-14T22:00:00Z");
    assert.equal(leaseAllowsOffline(driver, "2026-12-14T11:00:00Z"), true);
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

    const resultado = await issueLease(driver, forwarderFalso(publicKeyBase64, manipulado), {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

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

    const resultado = await issueLease(driver, forwarderFalso(publicKeyBase64, lease), {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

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

    const resultado = await issueLease(driver, conCatalogo, {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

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

    const reintento = await issueLease(driver, sinCatalogo, {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:30:00Z",
      headers: {},
    });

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

    const resultado = await issueLease(driver, caido, {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

    assert.equal(resultado.ok, false);
    assert.equal(resultado.code, "BACKEND");
  } finally {
    cerrar();
  }
});

// S18: el verificador PBKDF2 viaja firmado en el lease, se guarda en
// agent_cache.pin_hash del agente del turno y se limpia al limpiar el lease.
test("el verificador del PIN viaja firmado y se guarda en agent_cache (S18)", async () => {
  const { driver, cerrar } = await base();
  const verifier = "pbkdf2-sha256$210000$c2FsZC1kZS0xNi1ieXRlcw==$aGFzaC1kZS0zMi1ieXRlcy1wYXJhLXByb2Jhcg==";

  try {
    const { privateKey, publicKeyBase64 } = parDeClaves();
    const lease = leaseFirmado(privateKey, { agent_pin_verifier: verifier });

    const resultado = await issueLease(driver, forwarderFalso(publicKeyBase64, lease), {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });

    assert.equal(resultado.ok, true);
    const agente = loadAgent(driver, "AGT-1");
    assert.notEqual(agente, null);
    assert.equal(agente.pinHash, verifier);

    clearLease(driver);
    assert.equal(loadAgent(driver, "AGT-1").pinHash, null);

    // Modificar el verificador después de firmar rompe la firma (H2).
    const firmado = leaseFirmado(privateKey, { agent_pin_verifier: verifier });
    const alterado = { ...firmado, agent_pin_verifier: verifier.replace("210000", "1") };
    const rechazado = await issueLease(driver, forwarderFalso(publicKeyBase64, alterado), {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
      headers: {},
    });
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

    const resultado = await issueLease(driver, forwarder, {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:00:00Z",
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
    const reintento = await issueLease(driver, sinTasa, {
      sesionCajaId: "SES-1",
      now: "2026-12-14T10:30:00Z",
      headers: {},
    });
    assert.equal(reintento.ok, true);
    assert.equal(getMeta(driver, "rate"), "42.75");
  } finally {
    cerrar();
  }
});
