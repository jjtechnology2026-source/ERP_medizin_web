import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  METODOS_DEL_PROXY,
  esPathDelApi,
  validarPeticionDeProxy,
} from "../modules/core/api/proxy-url.ts";

describe("proxy: qué paths pasan al backend", () => {
  it("acepta los paths que el ERP usa de verdad", () => {
    for (const url of [
      "/admin/facturas",
      "/admin/facturas/sesion-actual",
      "/admin/bank-accounts",
      "/Orders/SearchOrders",
      "/admin/Facturacion/reporte_z",
      "/admin/facturas/abc-123",
    ]) {
      assert.equal(esPathDelApi(url), true, `${url} es un path del API`);
    }
  });

  it("rechaza la URL con userinfo que se llevaría el token", () => {
    // `https://medizins.com` + `@atacante.com/x` =
    // `https://medizins.com@atacante.com/x` → host atacante.com, con el Bearer.
    assert.equal(esPathDelApi("@atacante.com/admin/facturas"), false);
    assert.equal(esPathDelApi("@atacante.com"), false);
  });

  it("rechaza URLs absolutas y protocol-relative", () => {
    for (const url of [
      "https://atacante.com/x",
      "http://atacante.com/x",
      "//atacante.com/x",
      "\\\\atacante.com/x",
      "/\\atacante.com/x",
    ]) {
      assert.equal(esPathDelApi(url), false, `${url} no es un path del API`);
    }
  });

  it("rechaza caracteres de control: cortan headers", () => {
    assert.equal(esPathDelApi("/admin/facturas\nHost: atacante.com"), false);
    assert.equal(esPathDelApi("/admin/facturas\r\nX: y"), false);
    assert.equal(esPathDelApi("/admin/\u0000facturas"), false);
  });

  it("rechaza lo que no es un string", () => {
    for (const url of [undefined, null, 42, {}, [], ""]) {
      assert.equal(esPathDelApi(url), false);
    }
  });
});

describe("proxy: método HTTP", () => {
  it("normaliza a mayúsculas los métodos del ERP", () => {
    const peticion = validarPeticionDeProxy({ url: "/admin/facturas", method: "post" });
    assert.equal(peticion.ok, true);
    if (peticion.ok) assert.equal(peticion.method, "POST");
  });

  it("sin método, el default es GET", () => {
    const peticion = validarPeticionDeProxy({ url: "/admin/facturas" });
    assert.equal(peticion.ok, true);
    if (peticion.ok) assert.equal(peticion.method, "GET");
  });

  it("rechaza métodos que no son del ERP", () => {
    for (const method of ["TRACE", "CONNECT", "OPTIONS", "HEAD", "", "GET /x"]) {
      const peticion = validarPeticionDeProxy({ url: "/admin/facturas", method });
      assert.equal(peticion.ok, false, `${method} no se permite`);
    }
  });

  it("la lista de métodos permitidos es la que se documenta", () => {
    assert.deepEqual([...METODOS_DEL_PROXY], ["GET", "POST", "PUT", "PATCH", "DELETE"]);
  });

  it("un url inválido no depende del método", () => {
    const peticion = validarPeticionDeProxy({ url: "@atacante.com/x", method: "GET" });
    assert.equal(peticion.ok, false);
    if (!peticion.ok) assert.match(peticion.message, /paths del API/);
  });
});
