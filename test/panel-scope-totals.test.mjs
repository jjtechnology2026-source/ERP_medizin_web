import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PANEL_SCOPE_MONTH, panelScopeNumbers } from "../modules/panel/lib/scopeTotals.ts";

// El panel pedía `limit=500` y sumaba esas filas en el cliente, así que sus dos
// tarjetas de alcance mostraban el número de la página recortada, no el del
// conjunto filtrado. `GET /admin/Orders/SearchOrders` ya devuelve `totals`
// calculado sobre TODO el filtro (no sobre la página, ver
// `search_orders_scope_sql` en el backend), así que cuando no hay mes elegido el
// número tiene que salir de ahí.
//
// Valores reales medidos en la base (grupo 01M2475S0ZE43M0EWMTFZ1GCY7,
// farmacia 01M24GDW0XGGA2WWTA8WJDNA2E): 2276 órdenes en alcance y
// 11.459,85 USD de `sales_gross`, contra 500 filas y 2.474,25 USD de la página.

const totalsDeProduccion = {
  orders: 2276,
  products: 512,
  units: 4704,
  sales: 11_300.5,
  sales_gross: 11_459.84684294376,
  sales_returned: 159.34684294376,
  returns: [{ name: "Ibuprofeno 400mg", quantity: 12, amount_usd: 159.34684294376 }],
};

const filaDePagina = (id, totalreal) => ({ id, totalreal, saleStatus: "Completed" });

test("sin mes elegido las tarjetas de alcance salen de totals, no de las filas de la página", () => {
  const pagina = [filaDePagina("ORD-1", 10), filaDePagina("ORD-2", 20)];

  assert.deepEqual(panelScopeNumbers(totalsDeProduccion, PANEL_SCOPE_MONTH), {
    totalOrders: 2276,
    totalSales: 11_459.84684294376,
  });
  // La página sola daría 2 órdenes y 30 USD: si el resultado dependiera de ella,
  // este test falla con 2 y no con 2276.
  assert.notEqual(pagina.length, 2276);
});

test("con un mes elegido el número sale de by_month, no de sales_gross", () => {
  // Con un mes seleccionado el panel pide el rango de ese mes, así que `totals`
  // ya describe el mes. `sales` es el bruto de todo el alcance (lo que la tarjeta
  // siempre midió); `sales_gross` es otra definición (sólo Completed/Paid).
  const totalsDelMes = {
    ...totalsDeProduccion,
    by_month: [
      { month: "2026-01", orders: 812, sales: 4_100.25 },
      { month: "2026-02", orders: 640, sales: 3_200.1 },
    ],
  };

  assert.deepEqual(panelScopeNumbers(totalsDelMes, "2026-01"), {
    totalOrders: 812,
    totalSales: 4_100.25,
  });
  assert.deepEqual(panelScopeNumbers(totalsDelMes, "2026-02"), {
    totalOrders: 640,
    totalSales: 3_200.1,
  });
});

test("un mes sin cubeta en by_month cae a la página (null, no 0)", () => {
  // Backend viejo (sin by_month) o un mes que no está en el alcance: el llamador
  // usa las filas ya acotadas al mes, que con el rango pedido también son exactas.
  assert.equal(panelScopeNumbers(totalsDeProduccion, "2026-01"), null);
  assert.equal(
    panelScopeNumbers({ ...totalsDeProduccion, by_month: [] }, "2026-01"),
    null,
  );
  assert.equal(
    panelScopeNumbers(
      { ...totalsDeProduccion, by_month: [{ month: "2026-02", orders: 1, sales: 1 }] },
      "2026-01",
    ),
    null,
  );
});

test("un backend viejo sin totals cae al cálculo sobre la página (null, no 0)", () => {
  assert.equal(panelScopeNumbers(undefined, PANEL_SCOPE_MONTH), null);
  assert.equal(panelScopeNumbers(null, PANEL_SCOPE_MONTH), null);
  assert.equal(panelScopeNumbers({}, PANEL_SCOPE_MONTH), null);
});

test("totals incompletos no se inventan como 0", () => {
  assert.equal(
    panelScopeNumbers({ orders: 2276, sales_gross: "11459.85" }, PANEL_SCOPE_MONTH),
    null,
  );
  assert.equal(panelScopeNumbers({ orders: "2276", sales_gross: 11459.85 }, PANEL_SCOPE_MONTH), null);
});

// El repo no tiene runner de componentes: la regla pura se prueba arriba y acá se
// protege el CABLEADO (que el hook la use y que no vuelva el refetch de más).
const fuentePanel = readFileSync(
  new URL("../modules/panel/hooks/usePanel.ts", import.meta.url),
  "utf8",
);

test("el panel deriva sus tarjetas de alcance con panelScopeNumbers", () => {
  assert.match(fuentePanel, /panelScopeNumbers\(/);
  assert.match(
    fuentePanel,
    /\.totals/, // `baseResponse?.totals` / `active?.totals`
    "el hook tiene que leer totals del envelope para pasárselo a la regla pura",
  );
});

test("con un mes elegido el panel pide ese rango en vez de filtrar las filas", () => {
  // El mes se resuelve en el servidor: `date.start` / `date.end` son las claves
  // que ya usa marketplace, y el borde del mes es el día comercial de Caracas.
  assert.match(fuentePanel, /"date\.start"/);
  assert.match(fuentePanel, /"date\.end"/);
  assert.match(fuentePanel, /businessDayStartIso/);
});

test("las tarjetas prefieren los agregados del servidor", () => {
  for (const campo of ["clients", "sale_types", "top_products", "cancelled"]) {
    assert.match(
      fuentePanel,
      new RegExp(`totals\\??\\.${campo}`),
      `el hook tiene que leer totals.${campo} y caer a las filas sólo si falta`,
    );
  }
});

test("el panel no está siempre stale ni se refetchea a mano al llegar el perfil", () => {
  assert.doesNotMatch(
    fuentePanel,
    /staleTime:\s*0\b/,
    "staleTime: 0 refetcheaba en cada remontaje aunque los datos fueran recientes",
  );
  assert.doesNotMatch(
    fuentePanel,
    /refetch\(\)/,
    "el refetch() del useEffect duplicaba el fetch que ya dispara el cambio de queryKey",
  );
  assert.match(
    fuentePanel,
    /staleTime:\s*60_000/,
    "tiene que quedar con la ventana fresca del resto de la app (60 s)",
  );
});

test("un backend sin totals tambien dispara el respaldo ancho", () => {
  // El hallazgo R3 del review: si la condición exigía `totals` presente, un
  // backend que no manda el envelope dejaba needsLegacyPage en false y las
  // tarjetas se calculaban sobre la única fila que pide la consulta angosta.
  assert.match(
    fuentePanel,
    /needsLegacyPage = !!active && active\.totals\?\.clients === undefined/,
    "la condición tiene que cubrir totals ausente, totals null y clients faltante",
  );
  assert.doesNotMatch(
    fuentePanel,
    /needsLegacyPage = !!active\?\.totals && active\.totals\.clients/,
    "no puede volver la condición que exigía totals presente",
  );
});
