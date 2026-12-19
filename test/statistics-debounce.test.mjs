import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { statDebounceMs, debounce } from "../modules/statistics/lib/debounce.ts";

// La query de estadísticas incluye el rango de fechas en la queryKey, así que
// cada cambio de fecha disparaba un `SearchOrders?limit=500`. Un rango escrito a
// mano o arrastrado en el selector del navegador emite un `change` por segmento
// (y por cada día que se pasa por encima): sin debounce eso es un fetch por
// movimiento.

test("arrastrar el rango no dispara un fetch por movimiento", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disparos = [];
  const run = debounce((valor) => disparos.push(valor), 400);

  run("date.start=2026-01-01");
  run("date.start=2026-01-02");
  run("date.start=2026-01-03");
  run("date.start=2026-01-04&date.end=2026-01-31");

  assert.deepEqual(disparos, [], "no puede haber fetch antes de que el usuario pare");

  t.mock.timers.tick(399);
  assert.deepEqual(disparos, []);

  t.mock.timers.tick(1);
  assert.deepEqual(
    disparos,
    ["date.start=2026-01-04&date.end=2026-01-31"],
    "un solo fetch, con el último valor",
  );
});

test("una pausa mayor al retardo sí dispara el fetch", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disparos = [];
  const run = debounce((valor) => disparos.push(valor), 400);

  run("a");
  t.mock.timers.tick(400);
  run("b");
  t.mock.timers.tick(400);

  assert.deepEqual(disparos, ["a", "b"]);
});

test("cancel() descarta el disparo pendiente (desmontar no deja un fetch suelto)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disparos = [];
  const run = debounce((valor) => disparos.push(valor), 400);

  run("a");
  run.cancel();
  t.mock.timers.tick(1000);

  assert.deepEqual(disparos, []);
});

test("el retardo es una constante con nombre y no un número suelto en el JSX", () => {
  assert.equal(typeof statDebounceMs, "number");
  assert.ok(statDebounceMs >= 250 && statDebounceMs <= 1000, `retardo fuera de rango: ${statDebounceMs}`);
});

// Cableado: sin esto la regla pura pasa y la pantalla sigue pidiendo por tecla.
const fuenteEstadisticas = readFileSync(
  new URL("../modules/statistics/index.tsx", import.meta.url),
  "utf8",
);

test("la pantalla de estadísticas debouncea el rango antes de pedirlo", () => {
  assert.match(fuenteEstadisticas, /useDebouncedValue\(query/);
  assert.match(
    fuenteEstadisticas,
    /\[\s*"statistics-orders-v2",\s*debouncedQuery\s*\]/,
    "la queryKey tiene que llevar el rango ya debounceado",
  );
  assert.match(
    fuenteEstadisticas,
    /SearchOrders\?\$\{debouncedQuery\}/,
    "el endpoint tiene que llevar el mismo rango que la queryKey",
  );
});

test("las estadísticas tampoco quedan siempre stale", () => {
  assert.doesNotMatch(fuenteEstadisticas, /staleTime:\s*0\b/);
  assert.match(fuenteEstadisticas, /staleTime:\s*60_000/);
});

// Mismo request de más que tenía el panel: con `profile` en null la query sale
// sin `id_group`/`id_pharmacy` (todo el sistema) y el resultado se descarta
// cuando el perfil se hidrata y cambia la queryKey. Sin perfil no hay alcance.
test("las estadísticas no piden sin alcance antes de que el perfil se hidrate", () => {
  assert.match(fuenteEstadisticas, /enabled:\s*!!profile/);
});
