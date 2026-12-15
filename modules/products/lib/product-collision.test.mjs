import test from "node:test";
import assert from "node:assert/strict";
import { parseProductCollision } from "./product-collision.ts";

test("colision de EAN: extrae el codigo y el nombre del producto existente", () => {
  const message =
    "El código 7591234567890 ya pertenece a otro producto (Acetaminofen 500mg). No se creó el duplicado: el catálogo ya tiene ese código de barras.";
  assert.deepEqual(parseProductCollision(message), {
    barCode: "7591234567890",
    productName: "Acetaminofen 500mg",
  });
});

test("colision: conserva parentesis dentro del nombre del producto", () => {
  const message =
    "El código 7590000000001 ya pertenece a otro producto (Vitamina C (caja x 10)). No se creó el duplicado: usa el producto existente.";
  assert.deepEqual(parseProductCollision(message), {
    barCode: "7590000000001",
    productName: "Vitamina C (caja x 10)",
  });
});

test("otro Validation message: no se confunde con colision", () => {
  assert.equal(parseProductCollision("El código de barras es obligatorio."), null);
  assert.equal(
    parseProductCollision("El código 7591234567890 no es válido para este tipo de producto."),
    null,
  );
  assert.equal(parseProductCollision("No se creó el duplicado: error genérico."), null);
});

test("mensaje vacio o ausente: no es colision", () => {
  assert.equal(parseProductCollision(""), null);
  assert.equal(parseProductCollision("   "), null);
  assert.equal(parseProductCollision(null), null);
  assert.equal(parseProductCollision(undefined), null);
});
