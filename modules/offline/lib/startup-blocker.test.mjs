import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// S26/S27 (T29/T30): el bloqueo de arranque robusto (base en solo lectura B7 y
// comprobante impreso sin venta B2) tiene que estar MONTADO en la pantalla de
// caja del POS de escritorio, no solo escrito. En la web no monta nada (S9/G1).
//
// Las aserciones son estructurales porque el repo no tiene runner de
// componentes: se anclan al import y al elemento JSX, y a la guarda de
// capacidad del componente.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

const card = () => leer("../../cash-register/components/CashierSessionCard.tsx");
const blocker = () => leer("../components/OfflineStartupBlocker.tsx");

test("el bloqueo de arranque se monta en la tarjeta de caja del POS (T29/T30)", () => {
  const fuente = card();

  assert.match(
    fuente,
    /import OfflineStartupBlocker from "@\/modules\/offline\/components\/OfflineStartupBlocker";/,
    "la tarjeta de caja tiene que importar el bloqueo de arranque",
  );
  assert.equal(
    (fuente.match(/<OfflineStartupBlocker\s*\/>/g) ?? []).length,
    1,
    "el bloqueo de arranque se renderiza una sola vez en la tarjeta de caja",
  );
});

test("en la web el bloqueo de arranque no renderiza nada (S9/G1)", () => {
  const fuente = blocker();

  const guarda = fuente.indexOf("if (!CAPABILITIES.offline) return null;");
  const activo = fuente.indexOf("<OfflineStartupBlockerActive />");

  assert.notEqual(guarda, -1, "falta la guarda CAPABILITIES.offline");
  assert.notEqual(activo, -1, "falta el render del componente activo");
  assert.ok(guarda < activo, "la guarda de capacidad tiene que evaluarse antes de renderizar");
});
