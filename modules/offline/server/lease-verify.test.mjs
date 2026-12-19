import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

import {
  canonicalLeasePayload,
  verifyLeaseSignature,
} from "./lease-verify.ts";

// Reglas S3, S4, S6 y casos A1, A4, H1, H2 de `odd/tasks/pos-offline-desktop.md`:
// el permiso de turno lo firma el backend y el POS lo verifica sin red. Si la
// firma no verifica, no hay venta offline.

function parDeClaves() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });

  // Los ultimos 32 bytes del SPKI DER son la clave cruda ed25519.
  return {
    privateKey,
    publicKeyBase64: spki.subarray(spki.length - 32).toString("base64"),
  };
}

function firmar(lease, privateKey) {
  const payload = Buffer.from(canonicalLeasePayload(lease), "utf8");
  const raw = sign(null, payload, privateKey);

  return { ...lease, signature: `ed25519:${raw.toString("base64")}` };
}

function leaseBase() {
  return {
    terminal_id: "TERM-1",
    pharmacy_id: "FARM-1",
    group_id: "GRP-1",
    caja_id: "CAJA-1",
    sesion_caja_id: "SES-1",
    agent_id: "AGT-1",
    issued_at: "2026-12-14T10:00:00Z",
    expires_at: "2026-12-14T22:00:00Z",
    max_offline_hours: 12,
    min_app_version: "1.0.0",
    allowed_offline_ops: ["venta", "cobro", "arqueo"],
  };
}

test("un permiso firmado por el backend verifica en el POS", () => {
  const { privateKey, publicKeyBase64 } = parDeClaves();
  const lease = firmar(leaseBase(), privateKey);

  assert.equal(verifyLeaseSignature(lease, publicKeyBase64), true);
});

test("tocar cualquier campo del permiso rompe la firma (H2)", () => {
  const { privateKey, publicKeyBase64 } = parDeClaves();
  const lease = firmar(leaseBase(), privateKey);

  for (const cambio of [
    { ...lease, max_offline_hours: 999 },
    { ...lease, pharmacy_id: "FARM-2" },
    { ...lease, expires_at: "2030-01-01T00:00:00Z" },
    { ...lease, allowed_offline_ops: [...lease.allowed_offline_ops, "cierre"] },
  ]) {
    assert.equal(verifyLeaseSignature(cambio, publicKeyBase64), false);
  }
});

test("el payload canonico no lleva la firma y ordena las claves", () => {
  const lease = {
    zeta: 1,
    alpha: { b: 2, a: [3, 1] },
    signature: "ed25519:xxxx",
  };

  assert.equal(canonicalLeasePayload(lease), '{"alpha":{"a":[3,1],"b":2},"zeta":1}');
});

test("una firma de otra clave no verifica", () => {
  const { privateKey } = parDeClaves();
  const otra = parDeClaves();
  const lease = firmar(leaseBase(), privateKey);

  assert.equal(verifyLeaseSignature(lease, otra.publicKeyBase64), false);
});

test("sin firma, con prefijo raro o con base64 rota no hay permiso", () => {
  const { publicKeyBase64 } = parDeClaves();
  const base = leaseBase();

  assert.equal(verifyLeaseSignature(base, publicKeyBase64), false);
  assert.equal(verifyLeaseSignature({ ...base, signature: "rsa:abc" }, publicKeyBase64), false);
  assert.equal(verifyLeaseSignature({ ...base, signature: "ed25519:no-es-base64" }, publicKeyBase64), false);
  assert.equal(verifyLeaseSignature({ ...base, signature: "ed25519:AAAA" }, publicKeyBase64), false);
});

test("una clave publica invalida no habilita el permiso", () => {
  const { privateKey } = parDeClaves();
  const lease = firmar(leaseBase(), privateKey);

  assert.equal(verifyLeaseSignature(lease, "no-es-una-clave"), false);
  assert.equal(verifyLeaseSignature(lease, ""), false);
});
