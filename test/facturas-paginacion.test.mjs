import test from "node:test";
import assert from "node:assert/strict";

import {
  FACTURAS_POR_PAGINA,
  desglosarPaginaFacturas,
  facturaEstadoFiltro,
  facturaPageParams,
  hayPaginaSiguiente,
  paginaDeOffset,
  paginadorFacturas,
  paginasTotales,
  siguienteOffset,
} from "../modules/facturas/lib/facturas-paginacion.ts";

// La pantalla de facturas pide una página, no el período entero (spec S1). Estas
// piezas son las que arman la ventana (`limit`/`offset`), la que interpreta el
// envelope (`total`/`has_more`) y la que decide si el paginador puede avanzar.
// Corren con `node --test` sin loader de alias: el módulo no importa nada.

test("page 1 asks for the first window, with both bounds", () => {
  assert.deepEqual(facturaPageParams(1), { limit: FACTURAS_POR_PAGINA, offset: 0 });
});

test("page 3 skips two whole pages", () => {
  assert.deepEqual(facturaPageParams(3), { limit: FACTURAS_POR_PAGINA, offset: 40 });
});

test("a page size other than the default stays consistent", () => {
  assert.deepEqual(facturaPageParams(2, 50), { limit: 50, offset: 50 });
  assert.deepEqual(facturaPageParams(4, 50), { limit: 50, offset: 150 });
});

test("an impossible page still asks for a valid window", () => {
  // Página 0, negativa o NaN calcularía un `offset` negativo, que el backend no
  // puede servir: se cae en la primera página.
  assert.deepEqual(facturaPageParams(0), { limit: FACTURAS_POR_PAGINA, offset: 0 });
  assert.deepEqual(facturaPageParams(-3), { limit: FACTURAS_POR_PAGINA, offset: 0 });
  assert.deepEqual(facturaPageParams(Number.NaN), { limit: FACTURAS_POR_PAGINA, offset: 0 });
  assert.deepEqual(facturaPageParams(Infinity), { limit: FACTURAS_POR_PAGINA, offset: 0 });
  assert.deepEqual(facturaPageParams(2.7), { limit: FACTURAS_POR_PAGINA, offset: 20 });
});

test("no page ever produces a negative offset or one that is not a page multiple", () => {
  for (let page = 1; page <= 200; page += 1) {
    const { limit, offset } = facturaPageParams(page);
    assert.ok(offset >= 0, `página ${page} dio offset ${offset}`);
    assert.equal(offset % limit, 0, `página ${page} dio offset ${offset}`);
    assert.equal(offset, (page - 1) * limit);
  }
});

test("the params always carry limit next to offset, and limit is never 0", () => {
  // L5/D2: `offset` sin `limit` es HTTP 400. L5/D3: `limit: 0` también, y una
  // página vacía con `has_more: true` deja al cliente en bucle.
  for (const page of [1, 2, 7, 0, -1, 3.5, Number.NaN]) {
    for (const size of [undefined, 1, 20, 500, 0, -5, Number.NaN]) {
      const params = size === undefined ? facturaPageParams(page) : facturaPageParams(page, size);
      assert.deepEqual(Object.keys(params).sort(), ["limit", "offset"]);
      assert.ok(Number.isInteger(params.limit), `limit ${params.limit}`);
      assert.ok(params.limit >= 1, `limit ${params.limit}`);
      assert.ok(Number.isInteger(params.offset), `offset ${params.offset}`);
      assert.ok(params.offset >= 0, `offset ${params.offset}`);
    }
  }
});

test("the next window starts one whole page after the current one", () => {
  assert.equal(siguienteOffset(0), FACTURAS_POR_PAGINA);
  assert.equal(siguienteOffset(40), 60);
  // Un `offset` negativo no puede encoger la ventana.
  assert.equal(siguienteOffset(-40), FACTURAS_POR_PAGINA);

  for (let page = 1; page <= 50; page += 1) {
    const { limit, offset } = facturaPageParams(page);
    const siguiente = siguienteOffset(offset, limit);
    assert.equal(siguiente % limit, 0);
    assert.equal(siguiente, offset + limit);
    assert.equal(paginaDeOffset(siguiente, limit), page + 1);
    assert.equal(paginaDeOffset(offset, limit), page);
  }
});

test("has_more, not the row count, decides the next button", () => {
  // 100 facturas en páginas de 20: la última página viene llena (20 filas) y aun
  // así es la última. Un paginador que mira `rows === limit` ofrecería una sexta
  // página vacía.
  const ultima = facturaPageParams(5);
  assert.equal(ultima.offset, 80);
  assert.equal(hayPaginaSiguiente(false, 100, ultima.offset), false);

  const penultima = facturaPageParams(4);
  assert.equal(hayPaginaSiguiente(true, 100, penultima.offset), true);
});

test("the next button never points past the last row of total", () => {
  // Un flag que contradice a `total` (una fila borrada entre páginas) no avanza:
  // la página siguiente se vería vacía con la etiqueta «de N».
  assert.equal(hayPaginaSiguiente(true, 100, 80), false);
  assert.equal(hayPaginaSiguiente(true, 100, 99), false);
  assert.equal(hayPaginaSiguiente(true, 101, 80), true);
  // Sin total no hay nada que verificar detrás del flag.
  assert.equal(hayPaginaSiguiente(true, Number.NaN, 0), false);
});

test("total over page size counts the partial last page", () => {
  // 137 = 6 páginas llenas + 17 filas: 7 páginas, no 6.
  assert.equal(paginasTotales(137), 7);
  assert.equal(paginasTotales(140), 7);
  assert.equal(paginasTotales(141), 8);
  assert.equal(paginasTotales(1), 1);
  assert.equal(paginasTotales(20), 1);
  assert.equal(paginasTotales(21), 2);
});

test("an empty result still reads as one page", () => {
  // Un «Página 1 de 0» en la barra del paginador no significa nada.
  assert.equal(paginasTotales(0), 1);
  assert.equal(paginasTotales(-3), 1);
  assert.equal(paginasTotales(Number.NaN), 1);
});

test("the pager labels exactly the rows of the page it is showing", () => {
  assert.deepEqual(paginadorFacturas({ page: 1, total: 137, hasMore: true, rows: 20 }), {
    page: 1,
    totalPages: 7,
    desde: 1,
    hasta: 20,
    hayAnterior: false,
    haySiguiente: true,
  });

  // Última página parcial: manda el número de filas que devolvió el servidor.
  assert.deepEqual(paginadorFacturas({ page: 7, total: 137, hasMore: false, rows: 17 }), {
    page: 7,
    totalPages: 7,
    desde: 121,
    hasta: 137,
    hayAnterior: true,
    haySiguiente: false,
  });

  // Una página más allá del final (el total se encogió) no rotula filas.
  const fuera = paginadorFacturas({ page: 9, total: 137, hasMore: false, rows: 0 });
  assert.equal(fuera.totalPages, 7);
  assert.equal(fuera.desde, 0);
  assert.equal(fuera.hasta, 0);
  assert.equal(fuera.haySiguiente, false);
});

test("a paginated envelope yields the page, its total and has_more", () => {
  const pagina = desglosarPaginaFacturas({
    success: true,
    data: [{ id: "a" }, { id: "b" }],
    message: null,
    total: 5268,
    has_more: true,
  });

  assert.deepEqual(pagina.filas.map((fila) => fila.id), ["a", "b"]);
  assert.equal(pagina.total, 5268);
  assert.equal(pagina.has_more, true);
});

test("an empty page keeps the numbers the server sent", () => {
  const pagina = desglosarPaginaFacturas({
    success: true,
    data: null,
    message: null,
    total: 0,
    has_more: false,
  });

  assert.deepEqual(pagina.filas, []);
  assert.equal(pagina.total, 0);
  assert.equal(pagina.has_more, false);
});

test("a response without total is refused instead of shown as a one-page list", () => {
  // La forma histórica (`{success, data, message}`) y un array pelado no traen
  // `total`: convertirlos en página diría «1 de N» sobre las 5.268 facturas de
  // la ventana, que es el listado completo que S1 existe para dejar de bajar.
  assert.throws(
    () => desglosarPaginaFacturas({ success: true, data: [{ id: "a" }], message: null }),
    /total/,
  );
  assert.throws(() => desglosarPaginaFacturas([{ id: "a" }]), /total/);
  assert.throws(() => desglosarPaginaFacturas({ success: true, data: [], total: -1, has_more: false }), /total/);
});

test("a response with total but without has_more is refused too", () => {
  // Sin el flag, «Siguiente» deja de estar respaldado por el servidor.
  assert.throws(
    () => desglosarPaginaFacturas({ success: true, data: [], total: 5 }),
    /has_more/,
  );
});

// ── El filtro «Estado» (con/sin nota de crédito) viaja al servidor ──

// El estado del documento no es una columna de la factura: se resuelve cruzando
// `nota_credito`, que el navegador no tiene de la página que bajó. Por eso el
// único trabajo del cliente es mandar `con_nota_credito`, y nunca recortar el
// array que llegó.

test("con/sin nota de crédito become the server's con_nota_credito param", () => {
  assert.deepEqual(facturaEstadoFiltro("con-nc"), { con_nota_credito: true });
  assert.deepEqual(facturaEstadoFiltro("sin-nc"), { con_nota_credito: false });
});

test("«Todas» adds no param at all, so the request stays the historical one", () => {
  // Un `con_nota_credito: undefined` serializado por axios no viaja, pero el
  // objeto tampoco lo declara: el pedido sin filtro es el mismo de antes (S3).
  assert.deepEqual(facturaEstadoFiltro("all"), {});
  assert.deepEqual(facturaEstadoFiltro(undefined), {});
  // Un valor de un estado viejo o corrupto no inventa un filtro.
  assert.deepEqual(facturaEstadoFiltro("cualquiera"), {});
});

test("the estado param rides in the same request object as the window", () => {
  // Lo que arma la pantalla: el fragmento del estado más `limit`/`offset` del
  // paginador. Si el estado no llegara al request, este objeto lo delataría.
  const filtros = { ...facturaEstadoFiltro("con-nc"), ...facturaPageParams(2) };
  assert.deepEqual(filtros, {
    con_nota_credito: true,
    limit: FACTURAS_POR_PAGINA,
    offset: FACTURAS_POR_PAGINA,
  });
});

test("the page is shown exactly as the server sent it: no local filtering", () => {
  // Con el filtro puesto el servidor devuelve sólo facturas con nota de crédito,
  // pero este módulo no mira `nota_credito` ni recorta filas: si lo hiciera,
  // `total` (del servidor) dejaría de corresponder con lo que se ve y volvería
  // el defecto de T6, sólo que disfrazado.
  const pagina = desglosarPaginaFacturas({
    success: true,
    data: [
      { id: "a", con_nota_credito: true },
      { id: "b", con_nota_credito: false },
    ],
    message: null,
    total: 31,
    has_more: true,
  });

  assert.equal(pagina.filas.length, 2, "la página no se recorta en el cliente");
  assert.deepEqual(
    pagina.filas.map((fila) => fila.id),
    ["a", "b"],
    "el orden y las filas son los del servidor",
  );
  assert.equal(pagina.total, 31, "`total` es el del filtro, no el de la página");
});
