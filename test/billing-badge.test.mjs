/**
 * Badge de modo de facturación del navbar.
 *
 * El POS mostraba sólo dos estados ("Digital" / "Fiscal") derivados de
 * `usesDigitalBilling`, así que una farmacia puesta en `simple` seguía
 * diciendo "Fiscal". Estos casos fijan las tres etiquetas y, sobre todo, que
 * `simple` nunca vuelva a caer en "Fiscal".
 */
import test from "node:test";
import assert from "node:assert/strict";

import { resolveBillingBadge } from "../modules/auth/lib/billing-mode-badge.ts";

test("modo simple se muestra como Simple, no como Fiscal", () => {
  const badge = resolveBillingBadge("simple");

  assert.equal(badge.label, "Simple");
  assert.equal(badge.tone, "sky");
  assert.notEqual(badge.label, "Fiscal");
  assert.match(badge.title, /no fiscal/);
});

test("modo digital conserva la etiqueta y el tono que ya tenía", () => {
  const badge = resolveBillingBadge("digital");

  assert.equal(badge.label, "Digital");
  assert.equal(badge.tone, "emerald");
});

test("modo fiscal conserva la etiqueta y el tono que ya tenía", () => {
  const badge = resolveBillingBadge("fiscal");

  assert.equal(badge.label, "Fiscal");
  assert.equal(badge.tone, "amber");
});

test("sesión sin modo declarado cae en Fiscal", () => {
  assert.equal(resolveBillingBadge(undefined).label, "Fiscal");
  assert.equal(resolveBillingBadge(null).label, "Fiscal");
});

test("un valor inválido no promete comprobante no fiscal", () => {
  // `"SIMPLE"` en mayúsculas no es un modo válido: el backend guarda
  // minúsculas y `resolveModoFacturacion` ya normaliza, así que acá sólo
  // puede llegar basura.
  assert.equal(resolveBillingBadge("SIMPLE").label, "Fiscal");
  assert.equal(resolveBillingBadge("maquina").label, "Fiscal");
});
