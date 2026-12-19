import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "./testing.mjs";
import {
  FISCAL_RESERVA_AGOTADA_CODE,
  FISCAL_RESERVA_AUSENTE_CODE,
  consumeFiscalControl,
  loadFiscalReservation,
  saveFiscalReservation,
} from "./fiscal-reserva.ts";

test("D9: consume el bloque POS80 en orden, sin huecos y sin inventar al agotarse", async (t) => {
  const driver = await openBaseDePrueba(t, "fiscal-reserva");
  assert.deepEqual(consumeFiscalControl(driver), {
    ok: false,
    code: FISCAL_RESERVA_AUSENTE_CODE,
    message: consumeFiscalControl(driver).message,
  });

  saveFiscalReservation(driver, {
    sesionCajaId: "ses-1",
    serie: "POS80",
    desde: 101,
    hasta: 102,
  });
  assert.equal(loadFiscalReservation(driver).siguiente, 101);

  const a = consumeFiscalControl(driver);
  assert.equal(a.ok, true);
  assert.equal(a.numeroControl, "POS80-101");
  const b = consumeFiscalControl(driver);
  assert.equal(b.ok, true);
  assert.equal(b.numeroControl, "POS80-102");
  const c = consumeFiscalControl(driver);
  assert.equal(c.ok, false);
  assert.equal(c.code, FISCAL_RESERVA_AGOTADA_CODE);

  // Reemitir el mismo lease no reinicia un bloque ya consumido.
  saveFiscalReservation(driver, {
    sesionCajaId: "ses-1",
    serie: "POS80",
    desde: 101,
    hasta: 102,
  });
  assert.equal(loadFiscalReservation(driver).siguiente, 103);
});
