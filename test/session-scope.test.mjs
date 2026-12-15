import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requiereNuevoLogin } from "../modules/core/api/session-scope.ts";

const error = (status, data) => ({ response: { status, data } });

describe("403 que pide volver a iniciar sesión", () => {
  it("lo detecta con el mensaje real del backend", () => {
    // Lo que devuelve `RequestContext::effective_pharmacy` cuando el token no
    // trae el claim: el cajero ve este 403 en todos los endpoints con alcance.
    assert.equal(
      requiereNuevoLogin(
        error(403, {
          message:
            "Su sesión no tiene alcance de farmacia asignado; vuelva a iniciar sesión",
        }),
      ),
      true,
    );
  });

  it("lo detecta también en la forma `error` del ApiResponse", () => {
    assert.equal(
      requiereNuevoLogin(error(403, { error: "Su sesión no tiene alcance de farmacia asignado" })),
      true,
    );
  });

  it("lo detecta si el cuerpo es texto plano", () => {
    assert.equal(
      requiereNuevoLogin(error(403, "Su sesión no tiene alcance de farmacia asignado")),
      true,
    );
  });

  it("no confunde otros 403: el cajero no se desloguea por un permiso puntual", () => {
    for (const cuerpo of [
      { message: "No tiene permisos para esta operación" },
      { error: "Acceso denegado: rol insuficiente" },
      { message: "La farmacia solicitada no pertenece a su usuario" },
      { message: "Acceso denegado: segmento sin política de roles" },
    ]) {
      assert.equal(requiereNuevoLogin(error(403, cuerpo)), false, JSON.stringify(cuerpo));
    }
  });

  it("no se dispara con otros status", () => {
    const mensaje = "Su sesión no tiene alcance de farmacia asignado";
    for (const status of [400, 401, 404, 500]) {
      assert.equal(requiereNuevoLogin(error(status, { message: mensaje })), false);
    }
  });

  it("aguanta errores sin respuesta (red caída, timeout)", () => {
    for (const e of [undefined, null, {}, { message: "Network Error" }, { response: {} }]) {
      assert.equal(requiereNuevoLogin(e), false);
    }
  });
});
