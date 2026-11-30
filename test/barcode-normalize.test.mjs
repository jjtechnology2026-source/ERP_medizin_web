/**
 * El codigo de barra del carrito sale canonico hacia el backend y la fiscal.
 *
 * Regresion reproducida en produccion (Farma Aloandra, 30/11/2026): el carrito
 * llevaba `" 7702133445095"` -espacio al inicio- y el backend no encontro la
 * fila de inventario (`decrease_inventory: product has no inventory row`). La
 * orden quedo `PipelineFailed` con el comprobante ya impreso y el POS mostro
 * "la venta no se pudo registrar: 400".
 *
 * Run: npm run test:barcode
 */
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBarcode, hasUsableBarcode } from "../modules/cash-register/lib/barcode.ts";
import { buildFiscalPayload } from "../modules/cash-register/lib/fiscal-payload.ts";

test("quita el espacio del codigo que rompio la venta en produccion", () => {
  assert.equal(normalizeBarcode(" 7702133445095"), "7702133445095");
  assert.equal(normalizeBarcode("7702133445095 "), "7702133445095");
  assert.equal(normalizeBarcode("\t813333014169\n"), "813333014169");
});

test("quita separadores invisibles sin tocar los visibles", () => {
  assert.equal(normalizeBarcode("\uFEFF764451542389"), "764451542389");
  assert.equal(normalizeBarcode("000-52465"), "000-52465", "el guion identifica otro codigo");
  assert.equal(normalizeBarcode("00052465"), "00052465");
});

test("un codigo ausente o vacio no sirve para vender", () => {
  assert.equal(normalizeBarcode(null), "");
  assert.equal(normalizeBarcode(undefined), "");
  assert.equal(normalizeBarcode("   "), "");
  assert.equal(hasUsableBarcode("  "), false);
  assert.equal(hasUsableBarcode(" 7702133445095 "), true);
});

test("la fiscal recibe el sku sin espacios en los extremos", () => {
  const payload = buildFiscalPayload({
    rate: 1,
    client: { name: "Cliente", documento: "V123" },
    medications: [{ name: "HALLS", price: 5, quantity: 1, vat: 16, barCode: " 7702133445095" }],
    payments: [],
    totalreal: 5,
  });
  assert.equal(payload.items[0].sku, "7702133445095");
});
