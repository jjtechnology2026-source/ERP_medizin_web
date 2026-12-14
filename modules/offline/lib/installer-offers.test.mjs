import test from "node:test";
import assert from "node:assert/strict";

import { resolveCapabilities } from "./capabilities.ts";
import { resolveInstallerOffers } from "./installer-offers.ts";

// Regla S13 (`odd/tasks/pos-offline-desktop.md`): la descarga del instalador se
// ofrece SOLO en la web, debajo del login. El ejecutable ya instalado no se
// descarga a si mismo, y si no hay URL configurada no se muestra nada: nunca un
// boton roto.

const web = resolveCapabilities({ buildTarget: "web" });
const desktop = resolveCapabilities({ buildTarget: "desktop" });

const urls = {
  windows: "https://descargas.marapos.com/mara-pos-setup.exe",
  linux: "/api/desktop/download/linux",
  deb: "",
};

test("en la web se ofrecen las descargas configuradas (S13)", () => {
  const offers = resolveInstallerOffers(web, urls);

  assert.deepEqual(
    offers.map((offer) => offer.id),
    ["windows", "linux"],
  );
  assert.equal(offers[0].url, urls.windows);
  assert.equal(offers[0].label.length > 0, true);
});

test("en el ejecutable no se ofrece descargar otro ejecutable", () => {
  assert.deepEqual(resolveInstallerOffers(desktop, urls), []);
});

test("sin URLs configuradas no se muestra nada, nunca un boton roto", () => {
  assert.deepEqual(resolveInstallerOffers(web, {}), []);
  assert.deepEqual(resolveInstallerOffers(web, { windows: "   " }), []);
});

test("solo se aceptan URLs http(s) o rutas del mismo origen", () => {
  const rejected = [
    "javascript:alert(1)",
    "data:text/html,hola",
    "ftp://servidor/instalador.exe",
    "//dominio.externo/instalador.exe",
    "instalador.exe",
    "/",
  ];

  for (const url of rejected) {
    assert.deepEqual(
      resolveInstallerOffers(web, { windows: url }).map((offer) => offer.id),
      [],
      `deberia rechazar ${url}`,
    );
  }

  assert.deepEqual(
    resolveInstallerOffers(web, { windows: "HTTP://marapos.com/setup.exe" }).map(
      (offer) => offer.id,
    ),
    ["windows"],
  );
});

test("el orden es estable: windows, linux, deb", () => {
  const offers = resolveInstallerOffers(web, {
    deb: "/api/desktop/download/deb",
    linux: "/api/desktop/download/linux",
    windows: "/api/desktop/download/windows",
  });

  assert.deepEqual(
    offers.map((offer) => offer.id),
    ["windows", "linux", "deb"],
  );
});

test("los espacios de la configuracion se recortan", () => {
  const [offer] = resolveInstallerOffers(web, {
    windows: "  /api/desktop/download/windows  ",
  });

  assert.equal(offer.url, "/api/desktop/download/windows");
});
