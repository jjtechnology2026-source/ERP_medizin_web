// Cierre del Reporte Z por modo de facturación.
//
// La regla del dueño: TODOS los modos generan libro de ventas; lo que cambia es si
// hay papel y de dónde salen los montos. Estos casos fijan esa tabla para que el
// diálogo no la vuelva a decidir por su cuenta con el canal detectado.
//
// Specs: odd/tasks/reporte-z-libro-por-modo.md (S1–S9).

import test from "node:test";
import assert from "node:assert/strict";
import { cierrePorModo } from "../modules/cash-register/lib/z-report-mode.ts";
import { totalDelDiaZ } from "../modules/cash-register/lib/z-report.ts";

const MODOS = ["fiscal", "pos80", "simple", "digital"];

test("S1: en simple el cierre no imprime nada y no toca ninguna impresora", () => {
  const cierre = cierrePorModo("simple");
  assert.equal(cierre.imprime, false);
  assert.equal(cierre.canalDeclarado, null);
});

test("S7: en digital tampoco imprime y su libro sale de la base de datos", () => {
  const cierre = cierrePorModo("digital");
  assert.equal(cierre.imprime, false);
  assert.equal(cierre.canalDeclarado, null);
  assert.equal(cierre.fuenteLibro, "sistema");
});

test("S4: en pos80 el cierre se imprime obligatorio por la POS-58", () => {
  const cierre = cierrePorModo("pos80");
  assert.equal(cierre.imprime, true);
  assert.equal(cierre.canalDeclarado, "pos80");
});

test("S5: en pos80 el libro se arma con la data del backend, no con la máquina", () => {
  const cierre = cierrePorModo("pos80");
  assert.equal(cierre.fuenteLibro, "sistema");
  assert.equal(cierre.imprime, true);
});

test("S6: en fiscal se imprime por la máquina y el libro sale de su lectura", () => {
  const cierre = cierrePorModo("fiscal");
  assert.equal(cierre.imprime, true);
  assert.equal(cierre.fuenteLibro, "maquina");
  // Sin canal declarado: una terminal fiscal sigue detectando su canal como hoy,
  // así una farmacia con el servicio fiscal ausente no cambia de comportamiento.
  assert.equal(cierre.canalDeclarado, null);
});

test("S3: los cuatro modos tienen decisión y descripción propia", () => {
  for (const modo of MODOS) {
    const cierre = cierrePorModo(modo);
    assert.equal(typeof cierre.imprime, "boolean", `${modo} sin decisión de papel`);
    assert.ok(cierre.descripcion.trim().length > 0, `${modo} sin descripción para el operador`);
  }
});

test("S9: un modo que no imprime nunca saca su libro de una máquina que no tocó", () => {
  for (const modo of MODOS) {
    const cierre = cierrePorModo(modo);
    if (cierre.imprime) continue;
    assert.equal(cierre.fuenteLibro, "sistema", `${modo} no imprime pero declara la máquina`);
  }
});

test("S3: sólo la máquina fiscal saca el libro de su lectura", () => {
  for (const modo of MODOS) {
    assert.equal(
      cierrePorModo(modo).fuenteLibro === "maquina",
      modo === "fiscal",
      `${modo} con la fuente de libro equivocada`,
    );
  }
});

test("S8: el total del día suma lo fiscal y lo que quedó sin comprobante fiscal", () => {
  const total = totalDelDiaZ({
    totalSales: 0,
    nonFiscalSales: { count: 3, total: 1250.5 },
  });
  assert.deepEqual(total, { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
});

test("S8: sin ventas sin comprobante el total del día es el fiscal de siempre", () => {
  const total = totalDelDiaZ({ totalSales: 980, nonFiscalSales: null });
  assert.deepEqual(total, { fiscal: 980, sinComprobante: 0, total: 980 });
});

test("S8: el redondeo no arrastra centavos al sumar los dos bloques", () => {
  const total = totalDelDiaZ({
    totalSales: 100.1,
    nonFiscalSales: { count: 1, total: 0.2 },
  });
  assert.equal(total.total, 100.3);
});

// T11/S13: el historial del Z. Cada fila del listado muestra «Total ventas» y el
// listado publica `total_sales`, que es SOLO el bloque fiscal: un cierre `simple` se
// leia como «Bs 0,00» en un dia que si vendio. La fila arma su total con la misma
// regla del cierre (`totalDelDiaZ`), asi que con el bloque sin comprobante publicado
// muestra el dia completo y sin el bloque degrada al fiscal de siempre. Ningun caso
// puede dar `NaN` ni inventar un monto sin comprobante.

test("S13: una fila del historial con solo el bloque fiscal muestra el total fiscal", () => {
  const fila = { id: "z-1", fiscalDate: "2026-12-06", zNumber: 12, totalSales: 980, invoiceCount: 4 };
  assert.deepEqual(totalDelDiaZ(fila), { fiscal: 980, sinComprobante: 0, total: 980 });
});

test("S13: una fila con el bloque sin comprobante muestra el total del dia", () => {
  const fila = { id: "z-2", fiscalDate: "2026-12-06", zNumber: 13, totalSales: 0, nonFiscalSales: { count: 3, total: 1250.5 } };
  assert.deepEqual(totalDelDiaZ(fila), { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
  // Con los dos bloques el dia los suma: ninguno tape al otro.
  assert.equal(totalDelDiaZ({ ...fila, totalSales: 100 }).total, 1350.5);
});

// El bloque todavia puede no llegar (el listado no lo publica hasta que el backend
// lo acompañe). Faltar no puede romper la fila ni fabricar plata: cae al fiscal.
test("S13: sin el bloque, el total de la fila nunca es NaN ni inventa un monto", () => {
  const filas = [
    {},
    { totalSales: null },
    { totalSales: undefined, nonFiscalSales: null },
    { totalSales: null, nonFiscalSales: { total: null } },
    { totalSales: "no es un numero", nonFiscalSales: { total: undefined } },
  ];
  for (const fila of filas) {
    const total = totalDelDiaZ(fila);
    const detalle = JSON.stringify(fila);
    assert.ok(Number.isFinite(total.fiscal), `${detalle}: el bloque fiscal no es un numero`);
    assert.ok(Number.isFinite(total.sinComprobante), `${detalle}: el bloque sin comprobante no es un numero`);
    assert.ok(Number.isFinite(total.total), `${detalle}: el total del dia no es un numero`);
    assert.equal(total.sinComprobante, 0, `${detalle}: se invento un monto sin comprobante`);
    assert.equal(total.total, total.fiscal, `${detalle}: el total del dia se separo del fiscal sin bloque`);
  }
});

// `resolveModoFacturacion` es total: siempre devuelve uno de los cuatro modos. La
// salida de abajo es defensiva para un quinto modo que el backend pudiera adelantar,
// y tiene que caer del lado que MÁS papel saca, no del que menos: un modo que no
// sabemos leer no puede ser justamente el que cierra sin imprimir.
test("S10: un modo que no se pudo leer se resuelve como terminal fiscal, no como simple", () => {
  for (const modo of [null, undefined, "", "maquina_fiscal", "pos_80"]) {
    const cierre = cierrePorModo(modo);
    assert.equal(cierre.imprime, true, `${String(modo)} se cerro sin papel`);
    assert.equal(cierre.fuenteLibro, "maquina", `${String(modo)} invento un libro del sistema`);
    assert.equal(cierre.canalDeclarado, null, `${String(modo)} declaro un canal que no conoce`);
  }
});

test("S10: la salida defensiva es identica a la del modo fiscal", () => {
  assert.deepEqual(cierrePorModo(undefined), cierrePorModo("fiscal"));
});

// La regla es un lookup por clave: un modo con nombre de propiedad heredada devolveria
// un valor del prototipo cuyo `imprime` es undefined, y eso se leeria como "no imprime".
test("S10: un modo con nombre de propiedad heredada no devuelve un valor del prototipo", () => {
  for (const modo of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable"]) {
    const cierre = cierrePorModo(modo);
    assert.equal(cierre.imprime, true, `${modo} se leyo como si no imprimiera`);
    assert.equal(typeof cierre.descripcion, "string", `${modo} devolvio un valor del prototipo`);
    assert.deepEqual(cierre, cierrePorModo("fiscal"), `${modo} no cayo en el modo fiscal`);
  }
});
