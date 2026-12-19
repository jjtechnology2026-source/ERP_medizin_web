import test from "node:test";
import assert from "node:assert/strict";

import {
  closeApprovalResolved,
  closeApprovalStatus,
  closeResponseIsPendingApproval,
} from "./close-approval.ts";

test("C7: detecta el estado de aprobación en la respuesta de cierre y de sesión", () => {
  assert.equal(
    closeApprovalStatus({ success: true, data: { sesion_cerrada: { estado_cierre: "PENDIENTE" } } }),
    "pending",
  );
  assert.equal(
    closeApprovalStatus({ success: true, data: { sesion: { estado_cierre: "APROBADA" } } }),
    "approved",
  );
  assert.equal(
    closeApprovalStatus({ success: true, data: { sesion: { estado_cierre: "RECHAZADA" } } }),
    "rejected",
  );
  assert.equal(closeApprovalStatus({ success: true }), null);
  assert.equal(closeResponseIsPendingApproval({ success: true }), true);
  assert.equal(closeResponseIsPendingApproval({ data: { sesion_cerrada: { estado_cierre: "APROBADA" } } }), false);
  assert.equal(closeApprovalResolved({ data: { sesion: { estado_cierre: "RECHAZADA" } } }), true);
});
