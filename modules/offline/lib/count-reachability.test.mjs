import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// S11/S25: el conteo de un lote negativo tiene que ser alcanzable desde la UI
// real del POS de escritorio. La ruta existe en el sidecar, pero si ningun
// componente de produccion la llama el cajero nunca puede destrabar el cierre.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

test("COUNT_PATH tiene un llamador de produccion en la UI desktop (S11)", () => {
  const contador = leer("../components/OfflineLotCounts.tsx");
  const panel = leer("../components/OfflinePendingPanel.tsx");
  const cierre = leer("../components/OfflineCloseBlocker.tsx");

  assert.match(contador, /COUNT_PATH/, "el componente de conteo usa la ruta local reservada");
  assert.match(contador, /fetch\("\/api\/offline"/, "el conteo viaja por el transporte offline");
  assert.match(contador, /productId/, "el conteo manda el producto del lote");
  assert.match(contador, /lote/, "el conteo manda el lote");
  assert.match(contador, /Contar lote/i, "la accion se llama explicitamente contar lote");
  assert.match(contador, /tray-refresh/, "al contar se refresca el snapshot local");

  assert.match(panel, /OfflineLotCounts/, "la bandeja renderiza el conteo de lotes");
  assert.match(cierre, /OfflineLotCounts/, "el bloqueo de cierre tambien ofrece el conteo");
});

test("el conteo no existe en la web (S9/G1)", () => {
  const contador = leer("../components/OfflineLotCounts.tsx");
  const guarda = contador.indexOf("if (!CAPABILITIES.offline) return null;");
  const activo = contador.indexOf("<OfflineLotCountsActive");

  assert.notEqual(guarda, -1, "falta la guarda de capacidad");
  assert.ok(guarda < activo, "la guarda de capacidad va antes de renderizar");
});
