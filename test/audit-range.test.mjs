import test from "node:test";
import assert from "node:assert/strict";

import { AuditService } from "../modules/audit/services/audit.ts";

// PRESERVE: el audit es el único sitio de rango de repo B cuyo handler compara
// `timestamp <= $end_date` (borde INCLUSIVO). La migración al constructor único
// (`buildDateRangeParams(..., "inclusive")`) no puede cambiar ni un milisegundo de
// los límites que ya se mandaban.
//
// El script corre con `--import ./test/register-loader.mjs` para resolver el alias
// `@/` y con TZ=America/Caracas, igual que `test:date-utils`.

test("el rango de auditoría sigue siendo 00:00 Caracas → último ms del día", () => {
  const params = AuditService.buildParams(
    { startDate: "2026-12-07", endDate: "2026-12-07" },
    1,
    50,
  );

  assert.equal(params.start_date, "2026-12-07T04:00:00.000Z");
  assert.equal(params.end_date, "2026-12-08T03:59:59.999Z");

  // 07/12 23:59:59.999 Caracas entra (`<=`); 08/12 00:00 Caracas ya no.
  const endMs = Date.parse(String(params.end_date));
  assert.ok(Date.parse("2026-12-08T03:59:59.999Z") <= endMs);
  assert.ok(Date.parse("2026-12-08T04:00:00.000Z") > endMs);
});

test("un extremo vacío del filtro no agrega parámetros de fecha", () => {
  const soloDesde = AuditService.buildParams({ startDate: "2026-12-07" }, 1, 50);
  assert.equal(soloDesde.start_date, "2026-12-07T04:00:00.000Z");
  assert.equal("end_date" in soloDesde, false);

  const sinFechas = AuditService.buildParams({ action: "create" }, 1, 50);
  assert.equal("start_date" in sinFechas, false);
  assert.equal("end_date" in sinFechas, false);
});

test("los demás parámetros del filtro conservan su forma", () => {
  const params = AuditService.buildParams(
    {
      action: "update",
      entityName: "orders",
      entityId: "ORD-1",
      userId: "USR-9",
      startDate: "2026-12-01",
      endDate: "2026-12-07",
    },
    3,
    25,
  );

  assert.deepEqual(params, {
    action: "update",
    entity_name: "orders",
    entity_id: "ORD-1",
    user_id: "USR-9",
    limit: 25,
    offset: 50,
    start_date: "2026-12-01T04:00:00.000Z",
    end_date: "2026-12-08T03:59:59.999Z",
  });
});
