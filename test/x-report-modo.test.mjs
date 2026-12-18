import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const card = readFileSync(
  new URL("../modules/settings/components/FiscalConfigCard.tsx", import.meta.url),
  "utf8",
);

// S1/S4/S7/S9: el reporte X sigue la misma regla de modo que el Z: simple y
// digital no imprimen nada, y pos80 declara su canal en vez de detectar el fiscal.
test("el reporte X respeta el modo de facturación (S1, S4, S7, S9)", () => {
  const inicio = card.indexOf("const handleReportX");
  const fin = card.indexOf("const handlePairPos80");
  const cuerpo = card.slice(inicio, fin);
  assert.match(cuerpo, /cierrePorModo\(resolveModoFacturacion\(perfilX\)\)/);
  assert.match(cuerpo, /if \(!cierreX\.imprime\)/);
  assert.match(
    cuerpo,
    /resolveTerminalChannel\(\s*cierreX\.canalDeclarado \? \{ declaredChannel: cierreX\.canalDeclarado \} : \{\},?\s*\)/,
  );
});
