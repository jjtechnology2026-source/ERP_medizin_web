import test from "node:test";
import assert from "node:assert/strict";

import { construirPayloadZ, validarZPending, zOrigenFor } from "./z-report.ts";

// Reporte Z offline para los tres modos de facturacion (S15, S4 / caso C9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El payload tiene que ser el MISMO que arma el cliente online para cada origen:
// captura-maquina + registro en maquina fiscal, registro POS80 con serial
// sintetico, y registro libro sin lectura de maquina. Nada de nombres inventados.

const MAQUINA = {
  total: 2420,
  exento: 1000,
  base: 1210,
  iva: 210,
  doc_to: "844",
  detalle: { ultima_factura: 844, gravado_general: 1160, iva_general: 200 },
};

function entrada(overrides = {}) {
  return {
    modo: "maquina_fiscal",
    farmaciaId: "farm-1",
    fecha: "2026-11-14",
    numeroZ: 42,
    lecturaMaquina: MAQUINA,
    totales: { total: 2420, exento: 1000, base: 1210, iva: 210 },
    sesionCajaId: "ses-1",
    cajaId: "caja-1",
    agenteId: "agente-1",
    ...overrides,
  };
}

// S15: el origen que viaja al backend es exactamente el modo de facturacion.
test("zOrigenFor cubre los tres origenes (S15)", () => {
  assert.equal(zOrigenFor("maquina_fiscal"), "maquina_fiscal");
  assert.equal(zOrigenFor("pos80"), "pos80");
  assert.equal(zOrigenFor("libro"), "libro");
});

// S15: en maquina fiscal se sube la lectura de la maquina (captura-maquina) y
// despues el registro con el bloque `maquina` tal cual, como el cliente online.
test("maquina_fiscal arma captura-maquina y registro con la lectura de la maquina (S15)", () => {
  const payload = construirPayloadZ(entrada());

  assert.deepEqual(payload.capturaMaquina, {
    fiscal_date: "2026-11-14",
    z_number_maquina: 42,
    sesion_caja_id: "ses-1",
    maquina: MAQUINA,
  });
  assert.deepEqual(payload.registro, {
    z_number: 42,
    fiscal_date: "2026-11-14",
    maquina: MAQUINA,
    sesion_caja_id: "ses-1",
    origen: "maquina_fiscal",
  });
});

// S15/§10: POS80 no es la maquina fiscal. No hay captura ni bloque `maquina`; el
// serial se sintetiza igual que el fallback online (farmacia-fecha-Nº Z).
test("pos80 registra con origen pos80 y serial POS80 sin lectura de maquina (S15)", () => {
  const payload = construirPayloadZ(
    entrada({
      modo: "pos80",
      lecturaMaquina: null,
      totales: { total: 10 },
    }),
  );

  assert.equal(payload.capturaMaquina, null);
  assert.deepEqual(payload.registro, {
    z_number: 42,
    fiscal_date: "2026-11-14",
    fiscal_serial: "farm-1-2026-11-14-42",
    sesion_caja_id: "ses-1",
    origen: "pos80",
  });
  assert.equal("maquina" in payload.registro, false);
});

// S15: el libro no tiene papel ni lectura de maquina. Viaja con origen libro y
// sin maquina; si no hay numero de Z, el backend lo deriva como en el flujo online.
test("libro registra con origen libro, sin maquina y admite numero de secuencia del libro (S15)", () => {
  const conNumero = construirPayloadZ(
    entrada({
      modo: "libro",
      lecturaMaquina: null,
      numeroZ: "7",
      totales: { total: 100 },
    }),
  );

  assert.equal(conNumero.capturaMaquina, null);
  assert.deepEqual(conNumero.registro, {
    z_number: 7,
    fiscal_date: "2026-11-14",
    sesion_caja_id: "ses-1",
    origen: "libro",
  });
  assert.equal("maquina" in conNumero.registro, false);

  const sinNumero = construirPayloadZ(
    entrada({
      modo: "libro",
      lecturaMaquina: null,
      numeroZ: null,
      totales: { total: 100 },
    }),
  );
  assert.equal("z_number" in sinNumero.registro, false);
  assert.equal(sinNumero.registro.origen, "libro");
});

// S15: la lectura de maquina es obligatoria SOLO en maquina_fiscal; en pos80 y
// libro se puede encolar sin ella.
test("la lectura de maquina es obligatoria solo en maquina_fiscal (S15)", () => {
  const sinLectura = validarZPending(entrada({ lecturaMaquina: null }));
  assert.deepEqual(sinLectura, { ok: false, missing: ["lecturaMaquina"] });

  assert.deepEqual(validarZPending(entrada({ modo: "pos80", lecturaMaquina: null })), { ok: true });
  assert.deepEqual(
    validarZPending(entrada({ modo: "libro", lecturaMaquina: null, numeroZ: null })),
    { ok: true },
  );
});

// C9: los campos obligatorios se reportan por nombre exacto, no un error generico.
test("validarZPending nombra exactamente los campos que faltan (C9)", () => {
  assert.deepEqual(
    validarZPending(entrada({ fecha: "", numeroZ: null, totales: {} })),
    { ok: false, missing: ["fecha", "numeroZ", "totales"] },
  );

  assert.deepEqual(
    validarZPending(entrada({ modo: "pos80", fecha: "   ", lecturaMaquina: null, totales: {} })),
    { ok: false, missing: ["fecha", "totales"] },
  );

  assert.equal(validarZPending(entrada({ modo: "maquina_fiscal", lecturaMaquina: {} })).ok, false);
  assert.deepEqual(validarZPending(entrada({ totales: null })).missing, ["totales"]);
});
