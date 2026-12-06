import test from "node:test";
import assert from "node:assert/strict";
import {
  COUNT_FIELDS,
  emptyPhysicalCount,
  physicalTotals,
} from "../modules/cierre-caja/lib/physical-count.ts";

// El conteo físico del cierre tiene que poder declarar los mismos métodos que el
// del traspaso: si un método no se puede contar, su esperado aparece como
// faltante. Pasaba con Tarjeta USD y Otros USD: se vendía con tarjeta en divisas,
// el esperado lo incluía y el cajero no tenía dónde declararlo.

test("el conteo del cierre no pide Cashea: es cuenta por cobrar", () => {
  const campos = COUNT_FIELDS.map((campo) => campo.field);
  assert.ok(!campos.includes("cashea_ves"), `campos = ${campos.join(", ")}`);
});

test("el conteo del cierre pide tarjeta y otros en dólares", () => {
  const campos = COUNT_FIELDS.map((campo) => campo.field);
  assert.ok(campos.includes("tarjeta_usd"), `campos = ${campos.join(", ")}`);
  assert.ok(campos.includes("otros_usd"), `campos = ${campos.join(", ")}`);
});

test("el total en dólares suma tarjeta y otros", () => {
  const conteo = {
    ...emptyPhysicalCount(),
    efectivo_usd: 10,
    tarjeta_usd: 25.5,
    otros_usd: 4,
    divisa_electronica_usd: 6,
  };
  assert.equal(physicalTotals(conteo).usd, 45.5);
});

test("el total en bolívares suma todos los métodos contados", () => {
  const conteo = {
    ...emptyPhysicalCount(),
    efectivo_ves: 100,
    tarjeta_ves: 50,
    pagomovil_ves: 20,
    biopago_ves: 5,
    cashea_ves: 3,
    otros_ves: 2,
  };
  // Cashea no suma: es cuenta por cobrar, no efectivo en el cajón.
  assert.equal(physicalTotals(conteo).ves, 177);
});

test("un conteo vacío da cero en las dos monedas", () => {
  assert.deepEqual(physicalTotals(emptyPhysicalCount()), { ves: 0, usd: 0 });
});
