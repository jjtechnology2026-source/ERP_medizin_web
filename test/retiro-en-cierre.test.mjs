import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCashOutflows,
  buildCierreBalances,
  resolveTheoreticalBalance,
} from "../modules/cash-register/lib/cierre-caja.ts";
import { parseTransactionType } from "../modules/cash-register/lib/transaction-type.ts";

// --- El Retiro (depósito al banco, S43) en el cierre ---

test("el movimiento Retiro del backend se reconoce como salida, no como desconocido", () => {
  assert.equal(parseTransactionType("Retiro"), "withdrawal");
  assert.equal(parseTransactionType({ Retiro: null }), "withdrawal");
  assert.equal(parseTransactionType("retiro"), "withdrawal");
  // Los otros tres siguen igual.
  assert.equal(parseTransactionType("Venta"), "sale");
  assert.equal(parseTransactionType("Gasto"), "expense");
  assert.equal(parseTransactionType("Devolucion"), "refund");
  assert.equal(parseTransactionType(""), "unknown");
});

test("las salidas de efectivo suman gastos y retiros, e ignoran anuladas", () => {
  const total = buildCashOutflows([
    { type: "expense", amountVes: 10 },
    { type: "withdrawal", amountVes: 25.5 },
    { type: "sale", amountVes: 100 },
    { type: "refund", amountVes: 5 },
    { type: "withdrawal", amountVes: 999, voided: true },
  ]);
  assert.equal(total, 35.5);
});

test("un teórico autoritativo en cero es un cero de verdad, no un dato que falta", () => {
  // El turno vendió 50 y depositó 50 al banco: el esperado es 0.
  assert.equal(resolveTheoreticalBalance(0, 50, true), 0);
  assert.equal(resolveTheoreticalBalance(0, 50, false), 0);
  // Si el dato no vino, sí se usa el respaldo.
  assert.equal(resolveTheoreticalBalance(null, 50, true), 50);
  assert.equal(resolveTheoreticalBalance(undefined, 50, true), 50);
  assert.equal(resolveTheoreticalBalance(81525.36, 999, true), 81525.36);
});

test("el respaldo local descuenta el depósito al banco: no inventa un faltante", () => {
  const balances = buildCierreBalances({
    transactions: [
      { type: "sale", method: "efectivo", currency: "VES", amountVes: 50, originalAmount: 50 },
      { type: "withdrawal", method: "efectivo", currency: "VES", amountVes: 50, originalAmount: 50 },
    ],
    openingAmountVes: 0,
    authoritativeVes: null,
  });
  assert.equal(balances.theoreticalBalanceVes, 0);
});

test("el respaldo local con gasto tampoco infla el esperado", () => {
  const balances = buildCierreBalances({
    transactions: [
      { type: "sale", method: "efectivo", currency: "VES", amountVes: 100, originalAmount: 100 },
      { type: "expense", method: "efectivo", currency: "VES", amountVes: 30, originalAmount: 30 },
    ],
    openingAmountVes: 10,
    authoritativeVes: undefined,
  });
  assert.equal(balances.theoreticalBalanceVes, 80);
});
