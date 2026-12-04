import test from "node:test";
import assert from "node:assert/strict";
import {
  avisoDeDiferenciaMaquina,
  avisoSinLecturaMaquina,
  buildZSummary,
} from "../modules/cash-register/lib/z-report.ts";
import { buildReportTicket } from "../modules/cash-register/lib/pos80-ticket.ts";

test("Z cuadra: ventas por método == facturado y neto == bruto − devoluciones", () => {
  const z = buildZSummary({
    invoicedTotalVes: 20451.75,
    salesByMethod: [
      { label: "Efectivo Bs", amount: 12009.38 },
      { label: "Pago Movil", amount: 2646.76 },
      { label: "Tarjeta", amount: 5795.61 },
    ],
    deviationsByMethod: [{ label: "Tarjeta", amount: 5795.61 }],
  });

  assert.equal(z.grossTotal, 20451.75);
  assert.equal(z.totalDeviations, 5795.61);
  assert.equal(z.netTotal, 14656.14);
  assert.equal(z.salesDiff, 0);
  assert.equal(z.netDiff, 0);
  assert.equal(z.ok, true);
  // Neto por método: la devolución en Tarjeta la deja en 0 y no se lista.
  assert.deepEqual(z.payments, [
    { label: "Efectivo Bs", amount: 12009.38 },
    { label: "Pago Movil", amount: 2646.76 },
  ]);
});

test("Z descuadrado: faltan transacciones de venta → no cuadra", () => {
  const z = buildZSummary({
    invoicedTotalVes: 20451.75,
    salesByMethod: [
      { label: "Efectivo Bs", amount: 12009.38 },
      { label: "Pago Movil", amount: 2646.76 },
    ],
  });

  assert.equal(z.netTotal, 20451.75);
  assert.equal(z.salesDiff, -5795.61);
  assert.equal(z.netDiff, -5795.61);
  assert.equal(z.ok, false);
});

test("Z sin facturas no cuadra si hay cobros (y viceversa)", () => {
  const z = buildZSummary({
    invoicedTotalVes: 0,
    salesByMethod: [{ label: "Efectivo Bs", amount: 100 }],
  });
  assert.equal(z.ok, false);
  assert.equal(z.salesDiff, 100);
});

test("buildReportTicket: imprime devoluciones, neto, metodos y cuadre", () => {
  const bytes = buildReportTicket({
    header: { name: "Farmacia Test", rif: "J-123" },
    title: "REPORTE Z",
    date: "16/09/2026 12:34",
    fields: [],
    totals: [
      { label: "Ventas base", amount: 100 },
      { label: "IVA", amount: 16 },
    ],
    deviations: [{ label: "Efectivo Bs", amount: 10 }],
    paymentBreakdown: [{ label: "Efectivo Bs", amount: 106 }],
    total: 106,
    reconciliation: [
      { label: "Cuadre ventas", amount: 0 },
      { label: "Cuadre neto", amount: 0 },
    ],
  });
  const text = Buffer.from(bytes).toString("latin1");
  assert.ok(text.includes("Devoluciones (NC):"), "debe imprimir devoluciones");
  assert.ok(text.includes("TOTAL Bs 106,00"), "debe imprimir el total neto");
  assert.ok(text.includes("Por metodo de pago (neto):"));
  assert.ok(text.includes("Cuadre:"));
  assert.ok(text.includes("Cuadre ventas"));
  // El pie fiscal sale del papel: ni leyenda ni aviso de validez.
  assert.equal(text.toUpperCase().includes("NO FISCAL"), false);
  assert.equal(text.toLowerCase().includes("sin validez fiscal"), false);
});

// --- Reporte X (No Fiscal) sobre la POS80 ---

const { buildSessionSummary } = await import("../modules/cash-register/lib/z-report.ts");
const { runXReportFallback } = await import("../modules/cash-register/lib/fiscal-fallback-flow.ts");
const { renderNoFiscalTicket } = await import("../modules/cash-register/lib/pos80-print.ts");

test("buildSessionSummary: cobros, devoluciones y neto desde la sesion", () => {
  const s = buildSessionSummary({
    sessionInvoices: [{ totalVes: 20451.75 }],
    sessionTransactions: [
      { type: "sale", paymentMethod: "efectivo", amountVes: 12009.38 },
      { type: "sale", paymentMethod: "mobile", amountVes: 2646.76 },
      { type: "sale", paymentMethod: "card", amountVes: 5795.61 },
      { type: "devolucion", paymentMethod: "card", amountVes: 5795.61 },
      { type: "otro", paymentMethod: "card", amountVes: 999 },
    ],
  });
  assert.deepEqual(s.paymentBreakdown, [
    { label: "Efectivo Bs", amount: 12009.38 },
    { label: "Pago Movil", amount: 2646.76 },
    { label: "Tarjeta", amount: 5795.61 },
  ]);
  assert.deepEqual(s.deviationsByMethod, [{ label: "Tarjeta", amount: 5795.61 }]);
  assert.equal(s.summary.grossTotal, 20451.75);
  assert.equal(s.summary.netTotal, 14656.14);
  assert.equal(s.summary.ok, true);
});

test("runXReportFallback: imprime REPORTE X con neto y cuadre, sin persistir ni marcas fiscales", async () => {
  let printedTicket = null;
  const outcome = await runXReportFallback({
    header: { name: "Farmacia Test", rif: "J-123" },
    pharmacyId: "ph-1",
    sessionInvoices: [
      { controlNumber: "NF-1", totalVes: 100, lines: [{ subtotalVes: 100, vatPercentage: 16 }] },
      { controlNumber: "NF-2", totalVes: 50, lines: [{ subtotalVes: 50, vatPercentage: 0 }] },
    ],
    paymentBreakdown: [{ label: "Efectivo Bs", amount: 150 }],
    deviations: [],
    reconciliation: [
      { label: "Cuadre ventas", amount: 0 },
      { label: "Cuadre neto", amount: 0 },
    ],
    netTotal: 150,
    rate: 36.5,
    print: async (ticket) => {
      printedTicket = ticket;
      return { printed: true, via: "usb" };
    },
  });

  assert.equal(outcome.printed, true);
  assert.equal(printedTicket.kind, "report");
  assert.equal(printedTicket.title, "REPORTE X");
  assert.equal(printedTicket.total, 150);
  assert.ok(!printedTicket.fields.some((f) => f.label === "Nro Z"), "el X no lleva Nro Z");
  assert.ok(printedTicket.fields.some((f) => f.label === "Tasa USD"), "el X lleva la tasa");

  const text = Buffer.from(renderNoFiscalTicket(printedTicket)).toString("latin1");
  assert.ok(text.includes("REPORTE X"), "el ticket dice REPORTE X");
  assert.ok(!text.includes("REPORTE Z"), "no debe salir como Z");
  assert.ok(text.includes("TOTAL Bs 150,00"), "imprime el neto");
  assert.ok(text.includes("Cuadre:"), "imprime el cuadre");
  assert.equal(text.toUpperCase().includes("NO FISCAL"), false, "el papel no dice NO FISCAL");
  assert.equal(text.toLowerCase().includes("sin validez fiscal"), false);
});

// --- Diferencia entre las órdenes y la máquina fiscal (regla E) ---

test("sin lectura de máquina no hay aviso: no hay con qué comparar", () => {
  assert.equal(avisoDeDiferenciaMaquina(null), null);
  assert.equal(avisoDeDiferenciaMaquina({}), null);
  assert.equal(avisoDeDiferenciaMaquina({ diferencia: null }), null);
});

test("un cierre que cuadra no genera aviso", () => {
  assert.equal(
    avisoDeDiferenciaMaquina({
      diferencia: { total: 0, documentosEsperados: 52, documentosSistema: 52 },
    }),
    null,
  );
  // El redondeo del backend puede dejar centavos: menos de medio centavo no es nada.
  assert.equal(
    avisoDeDiferenciaMaquina({
      diferencia: { total: 0.004, documentosEsperados: 52, documentosSistema: 52 },
    }),
    null,
  );
});

test("una diferencia de monto se avisa con el monto", () => {
  const aviso = avisoDeDiferenciaMaquina({
    diferencia: { total: 827.74, documentosEsperados: 46, documentosSistema: 46 },
  });
  assert.ok(aviso);
  assert.equal(aviso.monto, 827.74);
  assert.equal(aviso.documentosMaquina, 46);
  assert.equal(aviso.documentosSistema, 46);
});

test("una diferencia sólo de documentos también se avisa", () => {
  // La máquina declara 52 facturas y el sistema tiene 46 en el rango: el monto puede
  // coincidir y aun así falta un documento.
  const aviso = avisoDeDiferenciaMaquina({
    diferencia: { total: 0, documentosEsperados: 52, documentosSistema: 46 },
  });
  assert.ok(aviso);
  assert.equal(aviso.monto, 0);
  assert.equal(aviso.documentosMaquina, 52);
  assert.equal(aviso.documentosSistema, 46);
});

test("el aviso nunca bloquea: sólo informa montos y documentos", () => {
  const aviso = avisoDeDiferenciaMaquina({ diferencia: { total: -40.5 } });
  assert.ok(aviso);
  assert.equal(aviso.monto, -40.5, "una diferencia negativa se informa con su signo");
  assert.equal(aviso.documentosMaquina, null);
  assert.equal(aviso.documentosSistema, null);
});

// --- El aviso «sin lectura de la máquina» sólo donde HAY máquina --------------

test("el aviso de sin lectura se muestra en modo fiscal", () => {
  assert.equal(avisoSinLecturaMaquina(false, "fiscal"), true);
});

test("el aviso de sin lectura no se muestra en los modos sin máquina", () => {
  // S5: en digital, simple y POS 80 el Z se agrega del sistema, así que no hay
  // lectura de máquina que pueda faltar. Avisar en cada cierre de esas farmacias
  // enseña al operador a ignorar el aviso que sí importa.
  for (const modo of ["digital", "simple", "pos80"]) {
    assert.equal(
      avisoSinLecturaMaquina(false, modo),
      false,
      `en ${modo} no hay máquina: no hay aviso`,
    );
  }
});

test("sin cierre o con lectura presente no hay aviso", () => {
  assert.equal(avisoSinLecturaMaquina(undefined, "fiscal"), false);
  assert.equal(avisoSinLecturaMaquina(null, "fiscal"), false);
  assert.equal(avisoSinLecturaMaquina(true, "fiscal"), false);
});
