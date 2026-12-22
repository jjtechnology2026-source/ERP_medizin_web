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

// T5 (`odd/tasks/z-report-modos-sin-maquina.md`, S2/S4): el modo decide cómo se
// arma el total del día. En `fiscal` las ventas sin comprobante siguen fuera del
// bloque fiscal y el total del día las suma; en los modos sin máquina fiscal el
// backend ya declara TODOS los documentos del día en `total_sales`, así que
// `non_fiscal_sales` es información y sumarlo contaba el día dos veces.

test("S8/S4: en modo fiscal el total del día suma lo fiscal y lo que quedó sin comprobante fiscal", () => {
  const total = totalDelDiaZ(
    { totalSales: 0, nonFiscalSales: { count: 3, total: 1250.5 } },
    "fiscal",
  );
  assert.deepEqual(total, { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
});

test("S8/S4: sin ventas sin comprobante el total del día es el fiscal de siempre", () => {
  const total = totalDelDiaZ({ totalSales: 980, nonFiscalSales: null }, "fiscal");
  assert.deepEqual(total, { fiscal: 980, sinComprobante: 0, total: 980 });
});

test("S4: en modo fiscal con ventas sin comprobante el total del día las suma una sola vez", () => {
  const total = totalDelDiaZ(
    { totalSales: 980, nonFiscalSales: { count: 2, total: 100 }, invoices: { count: 4 } },
    "fiscal",
  );
  assert.deepEqual(total, { fiscal: 980, sinComprobante: 100, total: 1080 });
});

test("S8: el redondeo no arrastra centavos al sumar los dos bloques", () => {
  const total = totalDelDiaZ(
    { totalSales: 100.1, nonFiscalSales: { count: 1, total: 0.2 } },
    "fiscal",
  );
  assert.equal(total.total, 100.3);
});

// T5/S2: la forma nueva del backend en los modos sin máquina fiscal. El Z #58 de
// Tía: 169.278,22 facturados en documentos `SIMPLE-`, declarados en `total_sales`
// y otra vez en `non_fiscal_sales` como información. Sumar los dos bloques daba
// Bs 338.556,44 en un día que vendió Bs 169.278,22.
test("T5/S2: en simple con la forma nueva el total del día es total_sales, sin duplicar", () => {
  const total = totalDelDiaZ(
    {
      totalSales: 169278.22,
      nonFiscalSales: { count: 12, total: 169278.22 },
      invoices: { count: 12 },
    },
    "simple",
  );
  assert.deepEqual(total, { fiscal: 169278.22, sinComprobante: 169278.22, total: 169278.22 });
  assert.notEqual(total.total, 338556.44, "el día se contó dos veces");
});

test("T5/S2: en simple con la forma nueva el bloque sin comprobante queda como información", () => {
  const total = totalDelDiaZ(
    { totalSales: 1000, nonFiscalSales: { count: 2, total: 150.5 }, invoices: { count: 5 } },
    "simple",
  );
  assert.equal(total.total, 1000);
  assert.equal(total.fiscal, 1000);
  assert.equal(total.sinComprobante, 150.5, "el monto sin comprobante no se pierde");
});

test("T5: en simple con la forma vieja (0/0) el total del día sigue sumando el bloque sin comprobante", () => {
  const total = totalDelDiaZ(
    {
      totalSales: 0,
      taxedSales: 0,
      exemptSales: 0,
      nonFiscalSales: { count: 3, total: 1250.5 },
      invoices: { count: 0 },
    },
    "simple",
  );
  assert.deepEqual(total, { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
});

test("T5: en simple con la forma vieja y el bloque en cero el total del día es cero", () => {
  const total = totalDelDiaZ(
    { totalSales: 0, nonFiscalSales: { count: 0, total: 0 }, invoices: { count: 0 } },
    "simple",
  );
  assert.deepEqual(total, { fiscal: 0, sinComprobante: 0, total: 0 });
});

test("T5/S2: pos80 y digital con la forma nueva tampoco duplican el día", () => {
  for (const modo of ["pos80", "digital"]) {
    const total = totalDelDiaZ(
      { totalSales: 860.4, nonFiscalSales: { count: 4, total: 860.4 }, invoices: { count: 4 } },
      modo,
    );
    assert.equal(total.total, 860.4, `${modo} contó el día dos veces`);
    assert.equal(total.fiscal, 860.4, `${modo} perdió el bloque fiscal`);
    assert.equal(total.sinComprobante, 860.4, `${modo} perdió el bloque sin comprobante`);
  }
});

test("T5: pos80 y digital con la forma vieja siguen sumando el bloque sin comprobante", () => {
  for (const modo of ["pos80", "digital"]) {
    const total = totalDelDiaZ(
      { totalSales: 0, nonFiscalSales: { count: 2, total: 500 }, invoices: { count: 0 } },
      modo,
    );
    assert.equal(total.total, 500, `${modo} dejó el día en cero`);
  }
});

// Los Z legacy de farmacias sin máquina fiscal que ya declaraban documentos
// (`invoices.count > 0`) son la forma nueva: el bloque fiscal ya es el día.
test("T5: la forma nueva se reconoce también por invoices.count cuando total_sales quedó en cero", () => {
  const total = totalDelDiaZ(
    { totalSales: 0, nonFiscalSales: { count: 2, total: 500 }, invoices: { count: 2 } },
    "simple",
  );
  assert.equal(total.total, 0, "con documentos declarados el bloque fiscal ya es el día");
});

// Mismo criterio defensivo que `cierrePorModo`: un modo que no se sabe leer cae del
// lado fiscal (que suma), nunca del lado que deja de sumar.
test("T5: sin modo o con un modo que no se sabe leer el total del día se resuelve como fiscal", () => {
  for (const modo of [undefined, null, "constructor", "toString", "maquina_fiscal"]) {
    const total = totalDelDiaZ(
      { totalSales: 980, nonFiscalSales: { count: 2, total: 100 } },
      modo,
    );
    assert.equal(total.total, 1080, `${String(modo)} no se resolvió como fiscal`);
  }
});

// T11/S13: el historial del Z. Cada fila del listado muestra «Total ventas» y el
// listado publica `total_sales`, que es SOLO el bloque fiscal: un cierre `simple` se
// leia como «Bs 0,00» en un dia que si vendio. La fila arma su total con la misma
// regla del cierre (`totalDelDiaZ`), asi que con el bloque sin comprobante publicado
// muestra el dia completo y sin el bloque degrada al fiscal de siempre. Ningun caso
// puede dar `NaN` ni inventar un monto sin comprobante.

test("S13: una fila del historial con solo el bloque fiscal muestra el total fiscal", () => {
  const fila = { id: "z-1", fiscalDate: "2026-12-06", zNumber: 12, totalSales: 980, invoiceCount: 4 };
  assert.deepEqual(totalDelDiaZ(fila, "fiscal"), { fiscal: 980, sinComprobante: 0, total: 980 });
  assert.deepEqual(totalDelDiaZ(fila, "simple"), { fiscal: 980, sinComprobante: 0, total: 980 });
});

test("S13: una fila con el bloque sin comprobante de la forma vieja muestra el total del dia", () => {
  const fila = { id: "z-2", fiscalDate: "2026-12-06", zNumber: 13, totalSales: 0, invoiceCount: 0, nonFiscalSales: { count: 3, total: 1250.5 } };
  assert.deepEqual(totalDelDiaZ(fila, "simple"), { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
  assert.deepEqual(totalDelDiaZ(fila, "fiscal"), { fiscal: 0, sinComprobante: 1250.5, total: 1250.5 });
});

// T5: el listado publica `totalSales` e `invoiceCount` (no el bloque `invoices`).
// Una fila de una farmacia sin maquina fiscal con la forma nueva trae los dos
// bloques con el mismo monto: en `simple` el dia es `totalSales`; en `fiscal` los
// dos bloques son ventas distintas y se suman.
test("T5: una fila del listado con la forma nueva no suma dos veces el dia", () => {
  const fila = { id: "z-3", fiscalDate: "2026-12-06", zNumber: 58, totalSales: 169278.22, invoiceCount: 12, nonFiscalSales: { count: 12, total: 169278.22 } };
  assert.equal(totalDelDiaZ(fila, "simple").total, 169278.22);
  assert.equal(totalDelDiaZ(fila, "pos80").total, 169278.22);
  assert.equal(totalDelDiaZ(fila, "digital").total, 169278.22);
  assert.equal(totalDelDiaZ(fila, "fiscal").total, 338556.44);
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
  for (const modo of MODOS) {
    for (const fila of filas) {
      const total = totalDelDiaZ(fila, modo);
      const detalle = `${modo} ${JSON.stringify(fila)}`;
      assert.ok(Number.isFinite(total.fiscal), `${detalle}: el bloque fiscal no es un numero`);
      assert.ok(Number.isFinite(total.sinComprobante), `${detalle}: el bloque sin comprobante no es un numero`);
      assert.ok(Number.isFinite(total.total), `${detalle}: el total del dia no es un numero`);
      assert.equal(total.sinComprobante, 0, `${detalle}: se invento un monto sin comprobante`);
      assert.equal(total.total, total.fiscal, `${detalle}: el total del dia se separo del fiscal sin bloque`);
    }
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
