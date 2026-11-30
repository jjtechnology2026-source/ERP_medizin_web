/**
 * El carrito guarda el codigo de barra canonico, venga del camino que venga.
 *
 * Es la puerta unica de los cuatro caminos de alta (busqueda, agregado manual,
 * escaner y presupuesto hidratado). Si el codigo entra sucio, el backend no
 * encuentra el inventario y la venta muere con el comprobante ya impreso.
 *
 * Run: npm run test:barcode
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { useCurrentOrderStore } from "../modules/cash-register/store/current-order.store.ts";

function med(barCode, extra = {}) {
  return {
    barCode,
    name: `MED ${barCode.trim()}`,
    price: 0.05,
    stock: 100,
    quantity: 1,
    vat: 16,
    ...extra,
  };
}

function cart() {
  return useCurrentOrderStore.getState().orders[useCurrentOrderStore.getState().currentOrderIndex];
}

beforeEach(() => {
  useCurrentOrderStore.getState().deleteAllOrders();
});

test("guarda el codigo sin el espacio que rompio la venta en produccion", () => {
  const result = useCurrentOrderStore.getState().addMedication(med(" 7702133445095"), 1);

  assert.equal(result.success, true);
  assert.equal(cart().medications.length, 1);
  assert.equal(cart().medications[0].barCode, "7702133445095");
});

test("el mismo producto con y sin espacio es UNA linea, no dos", () => {
  useCurrentOrderStore.getState().addMedication(med(" 7702133445095"), 1);
  useCurrentOrderStore.getState().addMedication(med("7702133445095"), 2);

  assert.equal(cart().medications.length, 1, "dos lineas del mismo producto duplican el renglon");
  assert.equal(cart().medications[0].quantity, 3);
});

test("no deja agregar un producto sin codigo de barra", () => {
  const result = useCurrentOrderStore.getState().addMedication(med("   "), 1);

  assert.equal(result.success, false);
  assert.match(result.error, /código de barra/i);
  assert.equal(cart().medications.length, 0, "sin codigo el backend no puede descontar stock");
});
