import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT,
  assessOrderDiscount,
  discountLimitMessage,
} from "./discount-limit.ts";

// Caso D3 de `odd/tasks/pos-offline-desktop.md`: el descuento permitido offline
// tiene un limite documentado (porcentaje sobre el subtotal) definido en un solo
// lugar. El modulo es puro: recibe las lineas y devuelve el veredicto.

test("el limite por defecto es un porcentaje documentado entre 0 y 100 (D3)", () => {
  assert.equal(typeof DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT, "number");
  assert.ok(DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT > 0);
  assert.ok(DEFAULT_OFFLINE_DISCOUNT_LIMIT_PERCENT < 100);
});

test("una venta sin descuento no supera el limite (D3)", () => {
  const res = assessOrderDiscount([{ price: 10, quantity: 2 }]);

  assert.equal(res.exceeded, false);
  assert.equal(res.discountPercent, 0);
  assert.equal(res.subtotal, 20);
  assert.equal(res.undiscountedSubtotal, 20);
});

test("un descuento dentro del limite se permite (D3)", () => {
  const res = assessOrderDiscount([{ price: 9.5, quantity: 1, discount: 5 }]);

  assert.equal(res.exceeded, false);
  assert.ok(Math.abs(res.discountPercent - 5) < 1e-9);
  assert.equal(res.subtotal, 9.5);
  assert.ok(Math.abs(res.undiscountedSubtotal - 10) < 1e-9);
});

test("justo en el limite no se bloquea; por encima si (D3)", () => {
  const enLimite = assessOrderDiscount(
    [{ price: 90, quantity: 1, discount: 10 }],
    { limitPercent: 10 },
  );
  const encima = assessOrderDiscount(
    [{ price: 85, quantity: 1, discount: 15 }],
    { limitPercent: 10 },
  );

  assert.equal(enLimite.exceeded, false);
  assert.equal(encima.exceeded, true);
  assert.ok(Math.abs(encima.discountPercent - 15) < 1e-9);
  assert.equal(encima.limitPercent, 10);
});

test("el porcentaje se calcula sobre el subtotal sin descuento de todas las lineas (D3)", () => {
  // Linea A: 100 con 15% => precio final 85. Linea B: 100 con 5% => 95.
  // Subtotal sin descuento 200, descuento 20 => 10% global.
  const res = assessOrderDiscount(
    [
      { price: 85, quantity: 1, discount: 15 },
      { price: 95, quantity: 1, discount: 5 },
    ],
    { limitPercent: 10 },
  );

  assert.equal(res.exceeded, false);
  assert.ok(Math.abs(res.discountPercent - 10) < 1e-9);
  assert.ok(Math.abs(res.discountAmount - 20) < 1e-9);
});

test("un limite configurable se valida y un descuento del 100% siempre queda fuera (D3)", () => {
  assert.throws(() => assessOrderDiscount([{ price: 1, quantity: 1 }], { limitPercent: -1 }));
  assert.throws(() => assessOrderDiscount([{ price: 1, quantity: 1 }], { limitPercent: 101 }));

  const total = assessOrderDiscount([{ price: 0, quantity: 1, discount: 100 }]);

  assert.equal(total.exceeded, true);
});

// S18/D3: el mensaje pide el PIN del agente (su propia contraseña), no un PIN
// separado de supervisor.
test("el mensaje del descuento pide el PIN del agente (S18, D3)", () => {
  const res = assessOrderDiscount([{ price: 8, quantity: 1, discount: 20 }]);

  assert.equal(
    discountLimitMessage(res),
    "El descuento de 20% supera el límite permitido sin conexión (10%): necesita el PIN del agente para continuar.",
  );
});
