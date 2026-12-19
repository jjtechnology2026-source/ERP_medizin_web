import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { apiBaseUrl } from "./api-url.ts";

// 4: Next inlinea `process.env.NEXT_PUBLIC_API_URL` en el build (tambien en los
// chunks del servidor), asi que la URL que exporta el shell (`MARA_POS_API_URL`)
// se ignoraba. El helper lee primero la variable de runtime; la del build queda
// como respaldo.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

function conEntorno(variables, fn) {
  const previos = {};
  for (const [clave, valor] of Object.entries(variables)) {
    previos[clave] = process.env[clave];
    if (valor === undefined) delete process.env[clave];
    else process.env[clave] = valor;
  }

  try {
    return fn();
  } finally {
    for (const [clave, previo] of Object.entries(previos)) {
      if (previo === undefined) delete process.env[clave];
      else process.env[clave] = previo;
    }
  }
}

test("MARA_POS_API_URL en runtime gana y se le quitan las barras finales", () => {
  conEntorno(
    {
      MARA_POS_API_URL: "  https://api.runtime.test///  ",
      NEXT_PUBLIC_API_URL: "https://build.test",
    },
    () => {
      assert.equal(apiBaseUrl(), "https://api.runtime.test");
    },
  );
});

test("sin MARA_POS_API_URL cae a NEXT_PUBLIC_API_URL", () => {
  conEntorno(
    { MARA_POS_API_URL: undefined, NEXT_PUBLIC_API_URL: " https://build.test/ " },
    () => {
      assert.equal(apiBaseUrl(), "https://build.test");
    },
  );

  // Una variable de runtime vacia no tapa el respaldo del build.
  conEntorno(
    { MARA_POS_API_URL: "   ", NEXT_PUBLIC_API_URL: "https://build.test" },
    () => {
      assert.equal(apiBaseUrl(), "https://build.test");
    },
  );
});

test("sin ninguna de las dos variables devuelve vacio", () => {
  conEntorno({ MARA_POS_API_URL: undefined, NEXT_PUBLIC_API_URL: undefined }, () => {
    assert.equal(apiBaseUrl(), "");
  });
});

test("la ruta offline no lee NEXT_PUBLIC_API_URL directo y el build exporta el respaldo", () => {
  const ruta = leer("../../../app/api/offline/route.ts");

  assert.doesNotMatch(ruta, /process\.env\.NEXT_PUBLIC_API_URL/);
  assert.match(ruta, /apiBaseUrl/);

  const build = leer("../../../scripts/build-desktop.sh");
  assert.match(
    build,
    /export NEXT_PUBLIC_API_URL="\$\{MARA_POS_API_URL:-https:\/\/medizins\.com\}"/,
  );
});
