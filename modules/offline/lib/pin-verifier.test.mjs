import test from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";

import { parsePinVerifier, verifyPinAgainstVerifier } from "./pin-verifier.ts";

// Verificador offline del PIN (S18 / caso H5 de `odd/tasks/pos-offline-desktop.md`).
// El backend guarda el PIN como argon2id, que Node no puede verificar sin una
// dependencia nativa nueva. Por eso el lease emite además un verificador PBKDF2
// que el POS sí puede recalcular con node:crypto.

const ITERATIONS = 210_000;
const SALT = Buffer.from("sal-de-16-bytesX", "utf8");
const PIN = "1234";

function verifierFor(pin = PIN, salt = SALT, iterations = ITERATIONS) {
  const hash = pbkdf2Sync(pin, salt, iterations, 32, "sha256");
  return `pbkdf2-sha256$${iterations}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

// S18: el formato es exactamente el que emite el backend. El PIN correcto verifica
// con los parámetros de PBKDF2 del contrato y el incorrecto nunca.
test("el verificador PBKDF2-HMAC-SHA256 verifica el PIN correcto y rechaza el incorrecto (S18)", () => {
  const verifier = verifierFor();

  assert.equal(verifyPinAgainstVerifier(PIN, verifier), true);
  assert.equal(verifyPinAgainstVerifier("9999", verifier), false);

  // El salt y la salida son binarios en base64 estándar con padding.
  const parsed = parsePinVerifier(verifier);
  assert.notEqual(parsed, null);
  assert.equal(parsed.iterations, 210_000);
  assert.equal(parsed.salt.length, 16);
  assert.equal(parsed.hash.length, 32);
});

// S18: los parámetros vienen de la cadena y se respetan al recalcular.
test("el verificador respeta las iteraciones y el salt guardados (S18)", () => {
  const salt = Buffer.alloc(16, 9);
  const verifier = verifierFor("4321", salt, 1234);
  const parsed = parsePinVerifier(verifier);

  assert.equal(parsed.iterations, 1234);
  assert.deepEqual(parsed.salt, salt);
  assert.equal(verifyPinAgainstVerifier("4321", verifier), true);
  assert.equal(verifyPinAgainstVerifier("1234", verifier), false);
});

// S18: un verificador ausente o malformado nunca autentica. El parser no lanza y
// devuelve null sin explicar qué parte falló.
test("un verificador ausente o malformado nunca autentica (S18, H5)", () => {
  const valido = verifierFor();
  const aPartes = valido.split("$");

  const malformados = [
    null,
    undefined,
    "",
    "   ",
    "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$hash",
    `pbkdf2-sha1$210000$${aPartes[2]}$${aPartes[3]}`,
    `pbkdf2-sha256$210000$${aPartes[2]}`,
    `pbkdf2-sha256$210000$${aPartes[2]}$${aPartes[3]}$extra`,
    "pbkdf2-sha256$cero$c2FsdA$aGFzaA==",
    "pbkdf2-sha256$0$c2FsdA$aGFzaA==",
    "pbkdf2-sha256$-1$c2FsdA$aGFzaA==",
    "pbkdf2-sha256$210000$no-es-base64!!$aGFzaA==",
    `pbkdf2-sha256$210000$${aPartes[2]}$`, // hash vacío
    `pbkdf2-sha256$210000$c2FsdA$${aPartes[3]}`, // salt de 4 bytes
    `pbkdf2-sha256$210000$${aPartes[2]}$aGFzaA==`, // hash de 4 bytes
  ];

  for (const verifier of malformados) {
    assert.equal(parsePinVerifier(verifier), null, `parsePinVerifier(${JSON.stringify(verifier)})`);
    assert.equal(
      verifyPinAgainstVerifier(PIN, verifier),
      false,
      `verifyPinAgainstVerifier(PIN, ${JSON.stringify(verifier)})`,
    );
  }
});
