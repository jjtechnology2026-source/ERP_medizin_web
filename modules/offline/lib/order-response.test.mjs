import test from "node:test";
import assert from "node:assert/strict";

import { parseSubmitOrderResponse } from "./order-response.ts";

// S25/A5: la respuesta 201 del camino local trae `orderId` + `offline: true`, no
// solo `id`. El POS tiene que leerla como venta guardada, sin confundirla con un
// fallo ni perder el id de la orden.

test("la venta guardada local (orderId + offline) se lee como exito (A5, S25)", () => {
  const result = parseSubmitOrderResponse({
    success: true,
    offline: true,
    orderId: "ORD-01JABC",
    id: "ORD-01JABC",
    message: "guardada local",
  });

  assert.equal(result.ordenId, "ORD-01JABC");
  assert.equal(result.offline, true);
  assert.equal(result.facturacion.error, null);
  assert.equal(result.facturacion.success, false, "no se inventa un comprobante fiscal");
});

test("la forma vieja con solo orderId + offline tambien se lee como exito (A5, S25)", () => {
  const result = parseSubmitOrderResponse({
    success: true,
    offline: true,
    orderId: "ORD-SOLO-ORDERID",
    message: "guardada local",
  });

  assert.equal(result.ordenId, "ORD-SOLO-ORDERID");
  assert.equal(result.offline, true);
});

test("la respuesta online conserva exactamente la lectura de id/idOrder y facturacion (PRESERVE)", () => {
  const result = parseSubmitOrderResponse([
    {
      id: "ORD-ONLINE",
      facturacion: {
        success: true,
        numero_control: "COO-1",
        resp: { url_pdf: "https://x/f.pdf" },
        error: null,
      },
    },
  ]);

  assert.equal(result.ordenId, "ORD-ONLINE");
  assert.equal(result.offline, false);
  assert.deepEqual(result.facturacion, {
    success: true,
    numeroControl: "COO-1",
    urlPdf: "https://x/f.pdf",
    error: null,
  });

  const conIdOrder = parseSubmitOrderResponse({ idOrder: "ORD-IDORDER" });
  assert.equal(conIdOrder.ordenId, "ORD-IDORDER");
  assert.equal(conIdOrder.offline, false);
});

test("una respuesta vacia o invalida no lanza ni inventa una orden", () => {
  const result = parseSubmitOrderResponse(null);

  assert.equal(result.ordenId, "");
  assert.equal(result.offline, false);
  assert.deepEqual(result.facturacion, {
    success: false,
    numeroControl: null,
    urlPdf: null,
    error: null,
  });
});
