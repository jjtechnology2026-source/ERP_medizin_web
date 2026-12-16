import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../../../app/api/offline/route.ts", import.meta.url), "utf8");

// S26/B7/B8: la intencion de venta escribe en SQLite antes de imprimir; tiene que
// pasar por la misma guarda de base solo-lectura/disco lleno que las demas rutas.
test("resolverIntencionVenta consulta checkWriteAllowed antes de escribir (S1)", () => {
  const inicio = route.indexOf("async function resolverIntencionVenta");
  assert.ok(inicio >= 0);
  const fin = route.indexOf("\n/**", inicio);
  const cuerpo = route.slice(inicio, fin > inicio ? fin : undefined);
  assert.match(cuerpo, /checkWriteAllowed\(\)/);
  assert.match(cuerpo, /rechazo/);
});
