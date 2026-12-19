import test from "node:test";
import assert from "node:assert/strict";

import {
  parseSubmitOrderResponse,
  sanitaryWarningMessage,
} from "./order-response.ts";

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
  assert.equal(result.sanitaryIncident, false);
  assert.deepEqual(result.warnings, []);
});

// E6: el sidecar marca la venta con incidente sanitario (lote vencido) y manda
// los avisos; el POS tiene que recibirlos para mostrarlos al cajero.
test("la respuesta local expone sanitaryIncident y warnings (E6)", () => {
  const warnings = [
    {
      code: "EXPIRED_LOT",
      productId: "prod-1",
      name: "Amoxicilina 500 mg",
      lote: "L1",
      vencimiento: "2025-12-31",
      message:
        "El lote de Amoxicilina 500 mg (lote L1) está vencido desde el 2025-12-31: la venta se registra como incidente sanitario.",
    },
  ];

  const result = parseSubmitOrderResponse({
    success: true,
    offline: true,
    orderId: "ORD-VENCIDA",
    id: "ORD-VENCIDA",
    message: "guardada local. AVISO SANITARIO: se vendió un lote vencido",
    sanitaryIncident: true,
    warnings,
  });

  assert.equal(result.ordenId, "ORD-VENCIDA");
  assert.equal(result.offline, true);
  assert.equal(result.sanitaryIncident, true);
  assert.deepEqual(result.warnings, warnings);
});

// E6: el aviso que ve el cajero es explicito y nombra producto y lote; sin
// incidente no se agrega nada al mensaje de venta guardada.
test("el aviso sanitario nombra producto y lote, y no aparece sin incidente (E6)", () => {
  const conIncidente = parseSubmitOrderResponse({
    offline: true,
    orderId: "ORD-VENCIDA",
    sanitaryIncident: true,
    warnings: [
      {
        code: "EXPIRED_LOT",
        productId: "prod-1",
        name: "Amoxicilina 500 mg",
        lote: "L1",
        vencimiento: "2025-12-31",
      },
    ],
  });

  const aviso = sanitaryWarningMessage(conIncidente);
  assert.match(String(aviso), /sanitari/i);
  assert.match(String(aviso), /Amoxicilina 500 mg/);
  assert.match(String(aviso), /L1/);

  const sinIncidente = parseSubmitOrderResponse({ offline: true, orderId: "ORD-OK" });
  assert.equal(sanitaryWarningMessage(sinIncidente), null);
});
