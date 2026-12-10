import test from "node:test";
import assert from "node:assert/strict";
import { casheaBsFromUsd, casheaUsdFromBs } from "../modules/cash-register/lib/cashea-amounts.ts";

test("cashea: el cajero escribe divisas y la orden guarda bolivares", () => {
  assert.equal(casheaBsFromUsd(52.5, 900), 47250);
});

test("cashea: el monto guardado en bolivares se muestra de vuelta en divisas", () => {
  assert.equal(casheaUsdFromBs(47250, 900), 52.5);
});

test("cashea: ida y vuelta no mueve el monto que ve el cajero", () => {
  const rate = 938.4036;
  for (const usd of [0.01, 5, 42.75, 52.5, 199.99]) {
    const bs = casheaBsFromUsd(usd, rate);
    assert.equal(casheaUsdFromBs(bs, rate), usd, `usd=${usd}`);
  }
});

test("cashea: una tasa invalida no produce NaN ni Infinity en los totales", () => {
  for (const rate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(casheaBsFromUsd(52.5, rate), 0, `rate=${rate}`);
    assert.equal(casheaUsdFromBs(47250, rate), 0, `rate=${rate}`);
  }
});

test("cashea: redondea a 2 decimales en ambas direcciones", () => {
  assert.equal(casheaBsFromUsd(1, 333.333), 333.33);
  assert.equal(casheaUsdFromBs(333.33, 333.333), 1);
});
