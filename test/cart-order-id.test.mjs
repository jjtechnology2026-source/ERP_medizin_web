/**
 * El id del carrito es la clave primaria de `orders`, no una etiqueta.
 *
 * Un id derivado de `Date.now()` colisiona: dos carritos abiertos en el mismo
 * milisegundo comparten clave y el segundo INSERT muere con
 * `Database record ... already exists` (500 "Failed to insert orders"). Y como
 * guardar una cotizacion o una nota de entrega ya escribe esa fila, el carrito
 * que la genero tiene que estrenar id antes de cobrarse.
 *
 * Run: npm run test:cart-id
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { useCurrentOrderStore } from "../modules/cash-register/store/current-order.store.ts";

// Crockford base32, sin I/L/O/U: es lo que emite el generador ULID.
const ORDER_ID = /^ORD-[0-9A-HJKMNP-TV-Z]{26}$/;

function state() {
  return useCurrentOrderStore.getState();
}

function cart() {
  const { orders, currentOrderIndex } = state();
  return orders[currentOrderIndex];
}

function med(barCode = "7702133445095") {
  return { barCode, name: "MED", price: 1, stock: 10, quantity: 1, vat: 0 };
}

beforeEach(() => {
  state().deleteAllOrders();
});

test("el id del carrito es un ULID, no un timestamp", () => {
  assert.match(cart().id, ORDER_ID);
});

test("carritos abiertos en el mismo milisegundo no comparten id", () => {
  const ids = [cart().id];
  for (let i = 0; i < 50; i++) {
    state().newOrder();
    ids.push(cart().id);
  }

  assert.equal(new Set(ids).size, ids.length, "dos carritos con el mismo id pisan la misma orden");
  for (const id of ids) assert.match(id, ORDER_ID);
});

test("renewOrderId estrena id sin tocar el contenido del carrito", () => {
  state().addMedication(med(), 2);
  const before = cart();
  assert.equal(before.medications.length, 1);

  state().renewOrderId();
  const after = cart();

  assert.notEqual(after.id, before.id, "el id tiene que cambiar: el viejo ya puede estar en `orders`");
  assert.match(after.id, ORDER_ID);
  assert.deepEqual(after.medications, before.medications);
  assert.equal(after.client, before.client);
});

test("renewOrderId solo toca el carrito activo", () => {
  state().newOrder(); // carrito 2 (activo)
  const firstId = state().orders[0].id;
  const secondId = cart().id;

  state().renewOrderId();

  assert.equal(state().orders[0].id, firstId, "el otro carrito conserva su id");
  assert.notEqual(cart().id, secondId);
});
