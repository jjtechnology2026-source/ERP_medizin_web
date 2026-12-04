import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildZRegisterPayload } from "../modules/cash-register/lib/fiscal-fallback-flow.ts";
import { maquinaDesdeReporte } from "../modules/cash-register/lib/fiscal-fallback.ts";
import {
  readBookRegistration,
  recordBookRegistration,
  recordLastZPrint,
  readLastZPrint,
} from "../modules/cash-register/lib/fiscal-fallback.ts";

// S4: imprimir el reporte Z y registrarlo en el libro de ventas son dos
// operaciones distintas. Imprimir nunca registra; registrar nunca imprime.

const memStorage = () => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
};

const identity = (over = {}) => ({
  pharmacyId: "pharm-1",
  zNumber: 42,
  fiscalSerial: "ABC123",
  via: "fiscal",
  printedAt: "2026-11-14T10:00:00.000Z",
  ...over,
});

test("registrar manda solo la identidad fiscal, nunca las facturas", () => {
  const payload = buildZRegisterPayload({ zNumber: 42, fiscalSerial: "ABC123", via: "fiscal" });
  assert.deepEqual(payload, {
    z_number: 42,
    fiscal_serial: "ABC123",
    origen: "maquina_fiscal",
  });
  assert.equal("invoices" in payload, false, "el registro no puede reenviar el rango de facturas");
});

test("el origen viaja siempre y dice de dónde salió el cierre", () => {
  // Sin print previo el cierre es una carga del libro; el backend no puede
  // adivinarlo y una fila sin origen era indistinguible de un Z ya impreso.
  assert.equal(buildZRegisterPayload().origen, "libro");
  assert.equal(buildZRegisterPayload(null).origen, "libro");
  assert.equal(buildZRegisterPayload({}).origen, "libro");
  assert.equal(
    buildZRegisterPayload({ zNumber: 7, fiscalSerial: "Z1F1234567" }).origen,
    "maquina_fiscal",
    "con identidad capturada y sin canal declarado, imprimió la máquina",
  );
  assert.equal(
    buildZRegisterPayload({ zNumber: 1930, fiscalSerial: "pharm-1-2026-11-14-1930", via: "pos80" }).origen,
    "pos80",
    "un Z de POS80 no puede etiquetarse como máquina fiscal",
  );
});

test("registrar sin identidad capturada no inventa numeros", () => {
  const sinNumeros = { origen: "libro" };
  assert.deepEqual(buildZRegisterPayload(), sinNumeros);
  assert.deepEqual(buildZRegisterPayload(null), sinNumeros);
  assert.deepEqual(buildZRegisterPayload({}), sinNumeros);
  assert.deepEqual(buildZRegisterPayload({ zNumber: 0, fiscalSerial: "  " }), sinNumeros);
  assert.deepEqual(
    buildZRegisterPayload({ zNumber: Number.NaN, fiscalSerial: "" }),
    sinNumeros,
  );
});

test("la identidad del ultimo print se guarda por farmacia y gana la ultima", () => {
  const storage = memStorage();
  recordLastZPrint(identity({ zNumber: 1 }), storage);
  recordLastZPrint(identity({ pharmacyId: "pharm-2", zNumber: 9 }), storage);
  recordLastZPrint(identity({ zNumber: 7 }), storage);

  assert.equal(readLastZPrint("pharm-1", storage)?.zNumber, 7, "gana el ultimo print de esa farmacia");
  assert.equal(readLastZPrint("pharm-2", storage)?.zNumber, 9);
  assert.equal(readLastZPrint("pharm-3", storage), null, "no se filtra la identidad de otra farmacia");
});

test("sin storage o con basura no explota y devuelve null", () => {
  assert.equal(readLastZPrint("pharm-1", memStorage()), null);
  assert.equal(readLastZPrint("", memStorage()), null);
  const corrupt = { getItem: () => "{no es json", setItem: () => {} };
  assert.equal(readLastZPrint("pharm-1", corrupt), null);
});

test("la carga del libro se recuerda por farmacia y fecha fiscal", () => {
  const storage = memStorage();
  recordBookRegistration(
    { pharmacyId: "pharm-1", fiscalDate: "2026-11-14", zNumber: 42, registeredAt: "2026-11-14T23:00:00.000Z" },
    storage,
  );
  recordBookRegistration(
    { pharmacyId: "pharm-2", fiscalDate: "2026-11-14", zNumber: 9, registeredAt: "2026-11-14T10:00:00.000Z" },
    storage,
  );
  recordBookRegistration(
    { pharmacyId: "pharm-1", fiscalDate: "2026-11-15", zNumber: 43, registeredAt: "2026-11-15T10:00:00.000Z" },
    storage,
  );

  assert.equal(readBookRegistration("pharm-1", storage)?.fiscalDate, "2026-11-15", "gana la ultima carga");
  assert.equal(readBookRegistration("pharm-2", storage)?.fiscalDate, "2026-11-14");
  assert.equal(readBookRegistration("pharm-3", storage), null, "no se filtra la carga de otra farmacia");
  assert.equal(readBookRegistration("", storage), null);
  assert.equal(
    readBookRegistration("pharm-1", { getItem: () => "{no es json", setItem: () => {} }),
    null,
  );
});

// La evidencia local tiene que llegar al aviso: si el registro del libro no se
// guarda, o la tarjeta no lo lee, el aviso falso vuelve.
test("la evidencia del libro llega desde el registro hasta el aviso", () => {
  const dialog = readFileSync(
    new URL("../modules/cash-register/components/ZReportDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.match(dialog, /recordBookRegistration/, "registrar el libro tiene que dejar la evidencia local");

  const card = readFileSync(
    new URL("../modules/settings/components/FiscalConfigCard.tsx", import.meta.url),
    "utf8",
  );
  assert.match(card, /readBookRegistration/, "la tarjeta tiene que leer esa evidencia");
  assert.match(card, /operation: target/, "la verificacion tiene que saber si va a imprimir o registrar");

  // El aviso no se suprime: cambia el texto cuando la fila es la carga del libro.
  const warning = readFileSync(
    new URL("../modules/cash-register/components/ZReportDayWarningDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.match(warning, /result\.bookOnly/, "el aviso tiene que explicar la carga del libro");
  assert.match(warning, /Sí, sacar el reporte Z/, "el aviso sigue pidiendo confirmacion");
});

// Cada operacion pide confirmacion explicita antes de abrir el dialogo del Z.
test("las dos operaciones piden confirmacion", () => {
  const card = readFileSync(
    new URL("../modules/settings/components/FiscalConfigCard.tsx", import.meta.url),
    "utf8",
  );
  assert.match(card, /<ZReportConfirmDialog\s+mode=\{/, "falta el modal de confirmacion");
  assert.doesNotMatch(
    card,
    /onClick=\{\(\) => setShowZReport\(/,
    "ningun boton puede abrir el dialogo sin confirmar",
  );
});

// El componente y la tarjeta no son ejecutables en node --test (JSX), asi que el
// contrato de "dos operaciones" se pinnea por fuente, igual que en pricing.test.mjs.
test("el dialogo Z no usa la ruta acoplada que imprime y registra de una", () => {
  const src = readFileSync(
    new URL("../modules/cash-register/components/ZReportDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(src, /runZReportFallback/, "la ruta que imprime y registra de una ya no debe usarse");
  assert.doesNotMatch(src, /persistFallbackZ/, "el dialogo no debe persistir el Z al imprimir");
  assert.doesNotMatch(src, /registrarAutomatico/, "imprimir no puede encadenar el registro");
  assert.match(src, /printZReportFallback/, "el modo imprimir usa la ruta de solo impresion");
});

test("la tarjeta abre las dos operaciones por separado", () => {
  const src = readFileSync(
    new URL("../modules/settings/components/FiscalConfigCard.tsx", import.meta.url),
    "utf8",
  );
  // Cada modo se pide desde su propio click: dos pedidos distintos, no uno solo
  // que decida adentro.
  assert.match(src, /requestZReport\("print"\)/, "falta el pedido del modo imprimir");
  assert.match(src, /requestZReport\("register"\)/, "falta el pedido del modo registrar");
  assert.match(src, /<ZReportDialog mode=/, "el dialogo debe recibir el modo explicito");
});

// El aviso de "ya hay un Z hoy" no puede vivir adentro del dialogo del Z: ese
// dialogo arranca solo al montarse, asi que la verificacion corre antes de
// abrirlo y el boton ya no lo abre de forma directa.
test("el aviso de Z duplicado corre antes de abrir el dialogo del Z", () => {
  const src = readFileSync(
    new URL("../modules/settings/components/FiscalConfigCard.tsx", import.meta.url),
    "utf8",
  );
  assert.match(src, /resolveZReportDayGuard/, "falta la verificacion del dia antes de abrir");
  assert.match(src, /<ZReportDayWarningDialog/, "falta el modal de aviso");
  assert.match(src, /listZReportsByDate/, "la verificacion debe consultar el libro del dia");
  assert.doesNotMatch(
    src,
    /onClick=\{\(\) => setShowZReport\(/,
    "ningun boton puede saltarse la verificacion abriendo el dialogo directo",
  );
});

// --- Lectura de la máquina (bloque `maquina` del Z) ---
//
// El Z guarda dos lecturas del mismo hecho: lo que imprimió la máquina y lo que
// calcula el sistema. Sin la primera no hay comparación posible, así que la
// identidad capturada al imprimir la lleva al backend.

test("la lectura de la máquina suma los componentes que informó", () => {
  const maquina = maquinaDesdeReporte({
    numberOfLastInvoice: 844,
    freeSalesTax: 1000,
    generalRate1Sale: 1160,
    generalRate1Tax: 200,
    reducedRate2Sale: 50,
    reducedRate2Tax: 10,
    additionalRate3Sale: 0,
    additionalRate3Tax: 0,
  });

  // `detalle` es la lectura cruda de la maquina: los componentes que informo,
  // sin derivar. Viaja al backend como evidencia para poder comparar contra lo
  // que calcula el sistema. Los campos de arriba se derivan de el.
  assert.deepEqual(maquina, {
    total: 2420,
    exento: 1000,
    base: 1210,
    iva: 210,
    doc_to: "844",
    detalle: {
      ultima_factura: 844,
      gravado_general: 1160,
      iva_general: 200,
      gravado_reducida: 50,
      iva_reducida: 10,
      gravado_adicional: 0,
      iva_adicional: 0,
    },
  });
});

test("sin montos en la trama no se inventa una lectura", () => {
  // Firmware cuyo layout no está documentado: el servicio devuelve null en todos
  // los montos. Un bloque en cero haría aparecer una diferencia falsa.
  assert.equal(maquinaDesdeReporte({ numberOfLastInvoice: 844 }), null);
  assert.equal(maquinaDesdeReporte({}), null);
  assert.equal(maquinaDesdeReporte(null), null);
  assert.equal(maquinaDesdeReporte(undefined), null);
});

test("registrar manda la lectura de la máquina cuando se capturó", () => {
  const payload = buildZRegisterPayload({
    zNumber: 113,
    fiscalSerial: "Z7C0038268",
    via: "fiscal",
    maquina: { total: 2420, exento: 1000, base: 1210, iva: 210, doc_to: "844" },
  });

  assert.deepEqual(payload.maquina, {
    total: 2420,
    exento: 1000,
    base: 1210,
    iva: 210,
    doc_to: "844",
  });
  assert.equal("invoices" in payload, false, "la lectura de la máquina no reenvía facturas");
});

test("sin lectura capturada el payload no lleva bloque de máquina", () => {
  assert.equal("maquina" in buildZRegisterPayload({ zNumber: 42, fiscalSerial: "ABC" }), false);
  assert.equal("maquina" in buildZRegisterPayload({ maquina: null }), false);
});
