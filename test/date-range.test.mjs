import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { readFileSync } from "node:fs";

import {
  businessDayStartIso,
  businessDayEndIso,
  businessDayEndExclusiveIso,
  buildDateRangeParams,
  localDayStr,
  localMonthStr,
  daysAgoDayStr,
  dayStrAddDays,
  dayStrWeekday,
} from "../modules/core/utils/date.ts";

// La regla (spec S1/S3): un filtro de rango se guarda como días de calendario
// Caracas (`YYYY-MM-DD`) y se convierte a límites de API solo en la frontera del
// request. «Del 7 al 7» tiene que devolver el día comercial completo: de
// 00:00:00.000 a 23:59:59.999 de Caracas (UTC−4 fijo).
//
// El offset es fijo, así que estos valores NO dependen del TZ del proceso: la
// suite se corre igual con TZ=America/Caracas, TZ=UTC y TZ=Asia/Tokyo.

const CARACAS_START_2026_12_07 = "2026-12-07T04:00:00.000Z";
const CARACAS_END_EXCLUSIVE_2026_12_07 = "2026-12-08T04:00:00.000Z";
const CARACAS_END_INCLUSIVE_2026_12_07 = "2026-12-08T03:59:59.999Z";

// --- Borde exclusive ---------------------------------------------------------

test("businessDayEndExclusiveIso abre el día siguiente a las 00:00 Caracas (04:00Z)", () => {
  assert.equal(businessDayEndExclusiveIso("2026-12-07"), CARACAS_END_EXCLUSIVE_2026_12_07);
});

test("el fin exclusive es exactamente el inicio del día siguiente", () => {
  assert.equal(businessDayEndExclusiveIso("2026-12-07"), businessDayStartIso("2026-12-08"));
});

test("del 7 al 7 con borde exclusive cubre el día comercial completo", () => {
  const { start, end } = buildDateRangeParams(
    { desde: "2026-12-07", hasta: "2026-12-07" },
    "exclusive",
  );
  assert.equal(start, CARACAS_START_2026_12_07);
  assert.equal(end, CARACAS_END_EXCLUSIVE_2026_12_07);

  const startMs = Date.parse(start);
  const endMs = Date.parse(end);

  // 06/12 23:59:59.999 Caracas (= 07/12 03:59:59.999Z): fuera del rango.
  assert.ok(Date.parse("2026-12-07T03:59:59.999Z") < startMs);
  // 07/12 00:00:00.000 Caracas: justo en el borde inferior.
  assert.ok(Date.parse(CARACAS_START_2026_12_07) >= startMs);
  // 07/12 23:59:59.999 Caracas (= 08/12 03:59:59.999Z): dentro del rango.
  assert.ok(Date.parse("2026-12-08T03:59:59.999Z") < endMs);
  // 08/12 00:00:00.000 Caracas: ya es el día siguiente, fuera.
  assert.ok(Date.parse("2026-12-08T04:00:00.000Z") >= endMs);
});

test("el borde exclusive no deja hueco sub-milisegundo: el fin inclusive lo cubre entero", () => {
  // `date < $end` (exclusive) y `date <= $end` (inclusive) tienen que cubrir
  // exactamente el mismo conjunto de instantes con precisión de milisegundo.
  assert.equal(
    Date.parse(businessDayEndExclusiveIso("2026-12-07")),
    Date.parse(businessDayEndIso("2026-12-07")) + 1,
  );
});

test("businessDayEndExclusiveIso cruza fin de mes, fin de año y 29 de febrero", () => {
  assert.equal(businessDayEndExclusiveIso("2026-09-30"), "2026-10-01T04:00:00.000Z");
  assert.equal(businessDayEndExclusiveIso("2026-12-31"), "2027-01-01T04:00:00.000Z");
  assert.equal(businessDayEndExclusiveIso("2028-02-29"), "2028-03-01T04:00:00.000Z");
});

// --- Modos del constructor único ---------------------------------------------

test("modo exclusive devuelve inicio inclusive y fin exclusivo", () => {
  assert.deepEqual(
    buildDateRangeParams({ desde: "2026-12-07", hasta: "2026-12-31" }, "exclusive"),
    { start: CARACAS_START_2026_12_07, end: "2027-01-01T04:00:00.000Z" },
  );
});

test("modo inclusive cierra en el último milisegundo del día Caracas", () => {
  assert.deepEqual(
    buildDateRangeParams({ desde: "2026-12-07", hasta: "2026-12-07" }, "inclusive"),
    { start: CARACAS_START_2026_12_07, end: CARACAS_END_INCLUSIVE_2026_12_07 },
  );
});

test("modo day devuelve el día de calendario tal cual, sin hora", () => {
  assert.deepEqual(
    buildDateRangeParams({ desde: "2026-12-07", hasta: "2026-12-07" }, "day"),
    { start: "2026-12-07", end: "2026-12-07" },
  );
});

test("un extremo vacío queda vacío: el backend no aplica ese límite", () => {
  assert.deepEqual(buildDateRangeParams({ desde: "2026-12-07" }, "exclusive"), {
    start: CARACAS_START_2026_12_07,
    end: "",
  });
  assert.deepEqual(buildDateRangeParams({ hasta: "2026-12-07" }, "inclusive"), {
    start: "",
    end: CARACAS_END_INCLUSIVE_2026_12_07,
  });
  assert.deepEqual(buildDateRangeParams({}, "day"), { start: "", end: "" });
});

test("un día inválido falla fuerte en los tres modos, nunca en silencio", () => {
  for (const mode of ["exclusive", "inclusive", "day"]) {
    assert.throws(
      () => buildDateRangeParams({ desde: "2026-12-07T00:00:00Z" }, mode),
      /Día inválido/,
      `${mode} debe rechazar un RFC3339 completo`,
    );
    assert.throws(() => buildDateRangeParams({ hasta: "7/12/2026" }, mode), /Día inválido/);
  }
});

// --- Día local de Caracas («hoy» de los pickers) ------------------------------

test("localDayStr devuelve el día Caracas, no el UTC ni el del proceso", () => {
  // 08/12 03:30Z todavía es 07/12 en Caracas (23:30). `toISOString()` diría 08/12
  // y un filtro con esa fecha escondería el día en curso.
  assert.equal(localDayStr(new Date("2026-12-08T03:30:00Z")), "2026-12-07");
  assert.equal(localDayStr(new Date("2026-12-07T04:00:00Z")), "2026-12-07");
  assert.equal(localDayStr(new Date("2026-12-07T03:59:59.999Z")), "2026-12-06");
});

test("daysAgoDayStr cuenta días de calendario Caracas", () => {
  // 07/12 23:30 Caracas (= 08/12 03:30Z): «hace 1 día» es el 06/12, no el 07/12.
  assert.equal(daysAgoDayStr(1, new Date("2026-12-08T03:30:00Z")), "2026-12-06");
  assert.equal(daysAgoDayStr(30, new Date("2026-12-08T03:30:00Z")), "2026-11-07");
  assert.equal(daysAgoDayStr(0, new Date("2026-12-08T03:30:00Z")), "2026-12-07");
});

test("dayStrAddDays es aritmética de calendario pura", () => {
  assert.equal(dayStrAddDays("2026-12-31", 1), "2027-01-01");
  assert.equal(dayStrAddDays("2026-01-01", -1), "2025-12-31");
  assert.equal(dayStrAddDays("2028-02-28", 1), "2028-02-29");
  assert.equal(dayStrAddDays("2026-12-07", 0), "2026-12-07");
  assert.throws(() => dayStrAddDays("2026-12-07T00:00:00Z", 1), /Día inválido/);
});

// --- Mes de calendario Caracas (bucket y filtro de mes del panel) ------------
// El mismo defecto que el día, un mes más grande: el panel agrupaba por
// `new Date().getMonth()` del navegador, así que después de las 20:00 Caracas una
// orden del día en curso caía en el mes siguiente, y el 1º el panel abría en el
// mes equivocado.

test("localMonthStr es el mes Caracas: 31/08 22:00 local sigue siendo agosto", () => {
  // 2026-09-01T02:00Z = 31/08 22:00 Caracas. El reloj del navegador ya dice
  // septiembre y contaba la orden del día en curso en el mes siguiente.
  assert.equal(localDayStr(new Date("2026-09-01T02:00:00Z")), "2026-08-31");
  assert.equal(localMonthStr(new Date("2026-09-01T02:00:00Z")), "2026-08");
});

test("localMonthStr abre el mes a las 00:00 Caracas (04:00Z), no a la medianoche UTC", () => {
  // 2026-09-01T03:59:59.999Z todavía es 31/08 en Caracas: el mes no cambió.
  assert.equal(localMonthStr(new Date("2026-09-01T03:59:59.999Z")), "2026-08");
  assert.equal(localDayStr(new Date("2026-09-01T04:00:00Z")), "2026-09-01");
  assert.equal(localMonthStr(new Date("2026-09-01T04:00:00Z")), "2026-09");
});

test("localMonthStr cruza el año en el borde Caracas, no en el de UTC", () => {
  assert.equal(localMonthStr(new Date("2027-01-01T02:00:00Z")), "2026-12");
  assert.equal(localMonthStr(new Date("2027-01-01T04:00:00Z")), "2027-01");
  assert.equal(localMonthStr(new Date("2026-01-15T12:00:00Z")), "2026-01");
});

test("localMonthStr deriva del día Caracas, no de una segunda regla de mes", () => {
  // Una sola fuente: el mes es el prefijo del día. Si alguien cambia el offset en
  // un solo lugar, estos dos tienen que moverse juntos.
  for (const instant of [
    "2026-09-01T02:00:00Z",
    "2026-09-01T04:00:00Z",
    "2026-12-31T23:30:00Z",
    "2027-01-01T03:59:59.999Z",
    "2028-02-29T22:00:00Z",
  ]) {
    const day = localDayStr(new Date(instant));
    assert.equal(localMonthStr(new Date(instant)), day.slice(0, 7), instant);
  }
});

// --- Cableado de los dos sitios que quedaron en el huso del navegador --------
// El repo no tiene runner de componentes: la regla pura se prueba arriba y acá se
// protege el CABLEADO (que el hook y el diálogo la usen de verdad). Sin esto, el
// helper pasa sus tests y el panel sigue agrupando por el reloj del navegador.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

/** Recorta `fuente` desde `desde` hasta `hasta`, ambos incluidos. */
function recorte(fuente, desde, hasta) {
  const inicio = fuente.indexOf(desde);
  assert.notEqual(inicio, -1, `falta el ancla de inicio: ${desde}`);
  const fin = fuente.indexOf(hasta, inicio + desde.length);
  assert.notEqual(fin, -1, `falta el cierre: ${hasta}`);
  return fuente.slice(inicio, fin + hasta.length);
}

test("el panel agrupa y filtra por mes Caracas (localMonthStr), no por el reloj del navegador", () => {
  const fuente = leer("../modules/panel/hooks/usePanel.ts");
  const getMonthKey = recorte(fuente, "const getMonthKey", "};");

  assert.match(
    getMonthKey,
    /localMonthStr\(/,
    "getMonthKey debe derivar el mes de localMonthStr (mes Caracas)",
  );
  assert.doesNotMatch(
    getMonthKey,
    /getFullYear\(\)|getMonth\(\)/,
    "getMonthKey no puede leer el año/mes del reloj del navegador",
  );
  assert.doesNotMatch(
    fuente,
    /\.getFullYear\(\)|new Date\(\)\.getMonth\(\)/,
    "usePanel no puede bucketear por el año/mes del navegador",
  );
});

test("el default de la fecha fiscal del Z es el día Caracas, no el día UTC", () => {
  const fuente = leer("../modules/cash-register/components/ZReportDialog.tsx");
  // El helper del default fiscal: su cuerpo no puede salir de `toISOString()`.
  const helper = recorte(fuente, "function today", "\n}");

  assert.match(
    helper,
    /localDayStr\(/,
    "el default de la fecha fiscal tiene que ser el día Caracas (localDayStr)",
  );
  assert.doesNotMatch(
    helper,
    /toISOString\(/,
    "abrir el Z a las 21:00 locales no puede ofrecer el día UTC siguiente como fecha fiscal",
  );
  assert.doesNotMatch(
    fuente,
    /new Date\(\)\.toISOString\(\)\.split\("T"\)\[0\]/,
    "ningún default de día del diálogo puede venir de toISOString()",
  );
});

test("dayStrWeekday coincide con el día de la semana real (0 = domingo)", () => {
  assert.equal(dayStrWeekday("2026-12-07"), 1); // lunes
  assert.equal(dayStrWeekday("2026-12-06"), 0); // domingo
  assert.equal(dayStrWeekday("2026-12-12"), 6); // sábado
  assert.throws(() => dayStrWeekday("07/12/2026"), /Día inválido/);
});

// --- Independencia del TZ del proceso ----------------------------------------

const DATE_MODULE_URL = new URL("../modules/core/utils/date.ts", import.meta.url).href;

const PROBE = `
const m = await import(${JSON.stringify(DATE_MODULE_URL)});
console.log(JSON.stringify({
  start: m.businessDayStartIso("2026-12-07"),
  endExclusive: m.businessDayEndExclusiveIso("2026-12-07"),
  endInclusive: m.businessDayEndIso("2026-12-07"),
  exclusive: m.buildDateRangeParams({ desde: "2026-12-07", hasta: "2027-01-01" }, "exclusive"),
  day: m.buildDateRangeParams({ desde: "2026-12-07", hasta: "2026-12-07" }, "day"),
  today: m.localDayStr(new Date("2026-12-08T03:30:00Z")),
  month: m.localMonthStr(new Date("2026-09-01T02:00:00Z")),
  daysAgo: m.daysAgoDayStr(30, new Date("2026-12-08T03:30:00Z")),
  addDays: m.dayStrAddDays("2026-12-31", 1),
  weekday: m.dayStrWeekday("2026-12-07"),
}));
`;

function probe(tz) {
  return execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", PROBE],
    { env: { ...process.env, TZ: tz, NODE_NO_WARNINGS: "1" }, encoding: "utf8" },
  ).trim();
}

test("la misma salida bajo TZ=UTC y TZ=Asia/Tokyo: la zona del operador no manda", () => {
  const expected = {
    start: CARACAS_START_2026_12_07,
    endExclusive: CARACAS_END_EXCLUSIVE_2026_12_07,
    endInclusive: CARACAS_END_INCLUSIVE_2026_12_07,
    exclusive: { start: CARACAS_START_2026_12_07, end: "2027-01-02T04:00:00.000Z" },
    day: { start: "2026-12-07", end: "2026-12-07" },
    today: "2026-12-07",
    month: "2026-08",
    daysAgo: "2026-11-07",
    addDays: "2027-01-01",
    weekday: 1,
  };

  assert.deepEqual(JSON.parse(probe("UTC")), expected);
  assert.deepEqual(JSON.parse(probe("Asia/Tokyo")), expected);
});
