import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { netSalesFromTotals } from "../modules/statistics/lib/totals.ts";

// "Total ventas (neto)" ya salía de `totals.sales` en la pantalla, pero la
// lectura estaba inline en el JSX (`typeof response?.totals?.sales === "number"`).
// Se extrae para poder probar que un backend sin totals —o con un valor que no
// es número— muestra "---" en vez de 0.
//
// Valor real medido en la base (grupo 01M2475S0ZE43M0EWMTFZ1GCY7, farmacia
// 01M24GDW0XGGA2WWTA8WJDNA2E): `totals.sales` = bruto del alcance − devoluciones.

test("con totals.sales numérico devuelve el neto del servidor tal cual", () => {
  assert.equal(netSalesFromTotals({ sales: 11_300.5 }), 11_300.5);
  assert.equal(netSalesFromTotals({ sales: 0 }), 0);
});

test("sin totals, o con un valor que no es número, devuelve null (la pantalla muestra ---)", () => {
  assert.equal(netSalesFromTotals(undefined), null);
  assert.equal(netSalesFromTotals(null), null);
  assert.equal(netSalesFromTotals({}), null);
  assert.equal(netSalesFromTotals({ sales: "11300.5" }), null);
  assert.equal(netSalesFromTotals({ sales: null }), null);
});

const fuenteEstadisticas = readFileSync(
  new URL("../modules/statistics/index.tsx", import.meta.url),
  "utf8",
);

test("la pantalla lee el neto con netSalesFromTotals", () => {
  assert.match(fuenteEstadisticas, /netSalesFromTotals\(/);
});
