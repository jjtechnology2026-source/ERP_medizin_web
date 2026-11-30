/**
 * El motivo del rechazo llega a la cajera, no el mensaje generico de axios.
 *
 * Regresion reproducida en produccion (30/11/2026): el backend rechazo la venta
 * con un motivo accionable, pero el POS mostro "Request failed with status code
 * 400" y, en el otro extremo, "La maquina fiscal no emitio el comprobante:
 * [object Object]" cuando el servicio fiscal respondio un 422 de validacion.
 * En los dos casos el motivo real se perdio.
 *
 * Run: npm run test:error-message
 */
import test from "node:test";
import assert from "node:assert/strict";
import { describeApiError, describeErrorBody } from "../modules/core/lib/error-message.ts";

test("un 400 con el motivo en `detail` se informa tal cual", () => {
  const error = {
    message: "Request failed with status code 400",
    response: { status: 400, data: { detail: "product has no inventory row" } },
  };
  assert.equal(describeApiError(error, "fallback"), "product has no inventory row");
});

test("el 422 de validacion del servicio fiscal NO se muestra como [object Object]", () => {
  const body = {
    detail: [
      {
        type: "greater_than",
        loc: ["body", "items", 0, "unit_price"],
        msg: "Input should be greater than 0",
        input: 0,
      },
    ],
  };
  const message = describeErrorBody(body);
  assert.equal(message, "items.0.unit_price: Input should be greater than 0");
  assert.doesNotMatch(message, /\[object Object\]/);
});

test("varios errores de validacion se informan todos, separados", () => {
  const body = {
    detail: [
      { loc: ["body", "customer", "document"], msg: "Field required" },
      { loc: ["body", "items"], msg: "List should have at least 1 item" },
    ],
  };
  assert.equal(
    describeErrorBody(body),
    "customer.document: Field required; items: List should have at least 1 item",
  );
});

test("acepta las tres claves que usa el backend Rust", () => {
  assert.equal(describeErrorBody({ message: "motivo en message" }), "motivo en message");
  assert.equal(describeErrorBody({ error: "motivo en error" }), "motivo en error");
  assert.equal(describeErrorBody({ detail: "motivo en detail" }), "motivo en detail");
});

test("un cuerpo en texto plano tambien se informa", () => {
  assert.equal(describeErrorBody("Bad Request: orden duplicada"), "Bad Request: orden duplicada");
});

test("una pagina HTML de error no se le muestra al cajero", () => {
  assert.equal(describeErrorBody("<!DOCTYPE html><html><body>502</body></html>"), null);
});

test("sin cuerpo utilizable cae al mensaje del error, no a un texto inventado", () => {
  const error = { message: "Request failed with status code 400", response: { data: null } };
  assert.equal(describeApiError(error, "fallback"), "Request failed with status code 400");
  assert.equal(describeApiError(undefined, "fallback"), "fallback");
});

test("un cuerpo anidado no pierde el motivo", () => {
  const body = { data: { error: { message: "orden duplicada" } } };
  assert.equal(describeErrorBody(body), "orden duplicada");
});
