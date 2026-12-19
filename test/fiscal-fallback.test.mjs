import test from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_NOTE_ERROR,
  isFiscalFailure,
  synthesizeFiscalNumber,
  synthesizeTrackingId,
  buildFallbackInvoice,
  applyFallbackInvoiceToOrder,
  buildFallbackZReport,
  caracasCalendarDate,
  buildFallbackNote,
  recordFallbackZ,
  isFallbackZ,
} from "../modules/cash-register/lib/fiscal-fallback.ts";
import { renderNoFiscalTicket } from "../modules/cash-register/lib/pos80-print.ts";
import { WIDTH } from "../modules/cash-register/lib/pos80-ticket.ts";
import {
  runOrderFallback,
  runZReportFallback,
  persistFallbackZ,
  runNoteFallback,
  buildSaleReprintTicket,
} from "../modules/cash-register/lib/fiscal-fallback-flow.ts";
import { fiscalItemsTotal, toBs2 } from "../modules/cash-register/lib/money.ts";
import {
  buildFiscalPayload,
  computeFiscalItemsExpectedTotal,
} from "../modules/cash-register/lib/fiscal-payload.ts";

const RATE = 771.0714;

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
  };
}

test("isFiscalFailure: error de transporte (null/undefined) es fallo", () => {
  assert.equal(isFiscalFailure(null), true);
  assert.equal(isFiscalFailure(undefined), true);
});

test("isFiscalFailure: success=false o error presente es fallo", () => {
  assert.equal(isFiscalFailure({ success: false }), true);
  assert.equal(isFiscalFailure({ success: true, error: "boom" }), true);
});

test("isFiscalFailure: numeroControl null/ausente es fallo", () => {
  assert.equal(isFiscalFailure({ success: true, numeroControl: null }), true);
  assert.equal(isFiscalFailure({ success: true }), true);
});

test("isFiscalFailure: exito completo no es fallo (canal local intacto)", () => {
  assert.equal(isFiscalFailure({ success: true, numeroControl: "001" }), false);
});

test("synthesize: fiscal number respeta prefijo y tracking id no vacio", () => {
  assert.ok(synthesizeFiscalNumber().startsWith("POS80-"));
  assert.ok(synthesizeFiscalNumber("NF").startsWith("NF"));
  assert.ok(synthesizeFiscalNumber().length > 0);
  assert.ok(synthesizeTrackingId().length > 0);
});

test("buildFallbackInvoice: urlpdf null y total = fiscalItemsTotal", () => {
  const order = {
    rate: RATE,
    medications: [
      { quantity: 1, price: 10.44 },
      { quantity: 3, price: 3.33 },
    ],
  };
  const invoice = buildFallbackInvoice(order);
  assert.equal(invoice.urlpdf, null);
  const items = order.medications.map((m) => ({
    quantity: m.quantity,
    unit_price: toBs2(m.price * (order.rate || 1)),
  }));
  assert.equal(invoice.total, fiscalItemsTotal(items));
});

test("invariante monetario: misma convencion que buildFiscalPayload", () => {
  const meds = [
    { name: "A", price: 10.44, quantity: 1, vat: 16 },
    { name: "B", price: 3.33, quantity: 3, vat: 8 },
    { name: "C", price: 7.89, quantity: 1.5, vat: 16 },
  ];
  const order = { rate: RATE, medications: meds };
  const invoice = buildFallbackInvoice(order);
  const payload = buildFiscalPayload({ ...order, payments: [], totalreal: 0 });
  assert.equal(invoice.total, computeFiscalItemsExpectedTotal(payload.items));
});

test("buildFallbackZReport: deriva rango y total de sessionInvoices", () => {
  const z = buildFallbackZReport({
    sessionInvoices: [
      { controlNumber: "A-1", totalVes: 100.5 },
      { controlNumber: "A-2", totalVes: 50.25 },
    ],
    pharmacyId: "PH1",
  });
  assert.equal(z.invoices.count, 2);
  assert.equal(z.invoices.doc_from, "A-1");
  assert.equal(z.invoices.doc_to, "A-2");
  assert.equal(z.total_sales, 150.75);
  assert.equal(z.fallback, true);
  assert.equal(z.credit_notes, null);
  assert.equal(z.debit_notes, null);
});

test("buildFallbackZReport: sin sessionInvoices igual queda poblado", () => {
  const now = new Date("2026-09-10T15:30:45.000Z");
  const z = buildFallbackZReport({ now, pharmacyId: "PH1" });
  assert.equal(typeof z.z_number, "number");
  assert.ok(z.fiscal_serial.length > 0);
  assert.equal(z.fiscal_date, "2026-09-10");
  assert.equal(z.invoices, null);
  assert.equal(z.total_sales, 0);
  assert.equal(z.fallback, true);
});

test("buildFallbackZReport: fiscal_date es el dia calendario de Caracas, no el UTC (20:00-24:00)", () => {
  // 21:44 Caracas del 30/09 = 01:44Z del 01/10 (UTC ya es el dia siguiente).
  const lateNight = buildFallbackZReport({
    now: new Date("2026-10-01T01:44:22.000Z"),
    pharmacyId: "PH1",
  });
  assert.equal(lateNight.fiscal_date, "2026-09-30");
  assert.equal(lateNight.fiscal_serial, `PH1-2026-09-30-${lateNight.z_number}`);

  // 23:59 Caracas del 29/09 = 03:59Z del 30/09.
  const justBeforeMidnight = buildFallbackZReport({
    now: new Date("2026-09-30T03:59:00.000Z"),
    pharmacyId: "PH1",
  });
  assert.equal(justBeforeMidnight.fiscal_date, "2026-09-29");

  // El helper exportado es la unica fuente de la conversion (no depende del TZ
  // del proceso; este test corre con TZ=UTC).
  assert.equal(caracasCalendarDate(new Date("2026-10-01T01:44:22.000Z")), "2026-09-30");
  assert.equal(caracasCalendarDate(new Date("2026-09-30T04:00:00.000Z")), "2026-09-30");
});

test("buildFallbackZReport: base/IVA/exento/IGTF exactos por linea", () => {
  const z = buildFallbackZReport({
    sessionInvoices: [
      {
        controlNumber: "A-1",
        totalVes: 116,
        lines: [
          { quantity: 1, unitPriceVes: 100, vatPercentage: 16 }, // base 100 + IVA 16
          { quantity: 2, unitPriceVes: 50, vatPercentage: 0 },   // exento 100
        ],
      },
    ],
    pharmacyId: "PH1",
  });
  assert.equal(z.taxed_sales, 100);
  assert.equal(z.iva_monto, 16);
  assert.equal(z.exempt_sales, 100);
  assert.equal(z.total_sales, 116);
  assert.equal(z.igtf_monto, 0);
});

test("buildFallbackZReport: sin lineas cae a todo gravado (no rompe el total)", () => {
  const z = buildFallbackZReport({
    sessionInvoices: [{ controlNumber: "A-1", totalVes: 150.75 }],
    pharmacyId: "PH1",
  });
  assert.equal(z.total_sales, 150.75);
  assert.equal(z.taxed_sales, 150.75);
  assert.equal(z.iva_monto, 0);
  assert.equal(z.exempt_sales, 0);
});

test("buildFallbackNote: banderas y error de fallback", () => {
  const note = buildFallbackNote();
  assert.equal(note.url_pdf, null);
  assert.equal(note.fiscal_success, false);
  assert.equal(note.fiscal_error, FALLBACK_NOTE_ERROR);
});

test("applyFallbackInvoiceToOrder: setea numeroControlInterno + facturacion.fallback", () => {
  const invoice = buildFallbackInvoice({
    rate: RATE,
    medications: [{ quantity: 1, price: 5 }],
  });
  const order = applyFallbackInvoiceToOrder({ id: "o1" }, invoice);
  assert.equal(order.numeroControlInterno, invoice.numeroControl);
  assert.equal(order.facturacion.fallback, true);
  assert.equal(order.facturacion.numeroControl, invoice.numeroControl);
  assert.equal(order.id, "o1");
});

test("registry: recordFallbackZ / isFallbackZ round-trip en storage inyectado", () => {
  const storage = fakeStorage();
  const marker = { pharmacyId: "PH1", fiscalDate: "2026-09-10", zNumber: 153045 };
  assert.equal(isFallbackZ(marker, storage), false);
  recordFallbackZ(marker, storage);
  assert.equal(isFallbackZ(marker, storage), true);
  assert.equal(
    isFallbackZ({ ...marker, zNumber: 1 }, storage),
    false,
  );
  recordFallbackZ(marker, storage);
  assert.equal(
    JSON.parse(storage.getItem("no-fiscal-z-reports")).length,
    1,
  );
});

// Ningun documento impreso por la POS80 puede mencionar "no fiscal": ni como
// titulo, ni como leyenda `** ... **`, ni con el aviso de validez.
function assertSinMarcasFiscales(text) {
  assert.equal(text.toUpperCase().includes("NO FISCAL"), false, "el papel no dice NO FISCAL");
  assert.equal(
    text.toLowerCase().includes("sin validez fiscal"),
    false,
    "el papel no dice 'sin validez fiscal'",
  );
}

test("pos80: la factura renderiza cabecera (farmacia+RIF) y no imprime marcas fiscales", () => {
  const bytes = renderNoFiscalTicket({
    kind: "sale",
    header: { name: "FARMACIA DEMO", rif: "J-12345678-9", address: "AV RAUL LEONI CC BOYACA LOCAL 7", phone: "+584161688296" },
    title: "",
    controlNumber: "POS80-000000000001",
    date: "10/09/2026 10:00",
    customerName: "Cliente General",
    customerDoc: "V-00000000",
    items: [{ qty: 1, description: "Producto", amount: 1.5 }],
    totals: [],
    total: 1.5,
    payments: [{ label: "Efectivo Bs", amount: 1.5 }],
  });
  const text = Buffer.from(bytes).toString("latin1");
  assert.ok(text.includes("FARMACIA DEMO"));
  assert.ok(text.includes("J-12345678-9"));
  assert.ok(text.includes("AV RAUL LEONI CC BOYACA LOCAL 7"));
  assert.ok(text.includes("Tlf: +584161688296"));
  assertSinMarcasFiscales(text);
  // Formato POS80: separadores de 48 columnas (80 mm, Font A).
  assert.equal(WIDTH, 48);
  assert.ok(text.includes("-".repeat(48)));
});

// El operador sigue viendo que la facturacion digital fallo, pero sin la frase.
test("mensajes visibles: ninguno menciona 'no fiscal'", () => {
  assert.equal(
    FALLBACK_NOTE_ERROR.toLowerCase().includes("no fiscal"),
    false,
    "el error de la nota que se muestra en pantalla no dice 'no fiscal'",
  );
});

// --- C2: order persistence via submitOrder on the fallback path ---

test("runOrderFallback: reintenta submitOrder con los identificadores sintetizados si fallo el transporte", async () => {
  const submitCalls = [];
  const printDocs = [];
  const outcome = await runOrderFallback({
    header: { name: "FARMACIA", rif: "J-1" },
    order: {
      rate: RATE,
      medications: [
        { quantity: 1, price: 5, name: "PARACETAMOL 500MG", barCode: "7591234567890" },
        { quantity: 2, price: 1, name: "SIN CODIGO" },
      ],
    },
    initialResult: null,
    transportFailed: true,
    saleType: "digital",
    sessionId: "s1",
    submitOrder: async (order, saleType, sessionId) => {
      submitCalls.push({ order, saleType, sessionId });
      return { facturacion: "stored", ordenId: "o9" };
    },
    print: async (doc) => { printDocs.push(doc); return { printed: true, via: "usb" }; },
  });
  assert.equal(submitCalls.length, 1);
  assert.equal(submitCalls[0].saleType, "digital");
  assert.equal(submitCalls[0].sessionId, "s1");
  assert.equal(typeof submitCalls[0].order.numeroControlInterno, "string");
  assert.equal(submitCalls[0].order.facturacion.fallback, true);
  assert.equal(submitCalls[0].order.facturacion.numeroControl, submitCalls[0].order.numeroControlInterno);
  assert.equal(outcome.ordenId, "o9");
  assert.equal(outcome.fiscalFallback, true);
  assert.equal(printDocs.length, 1);
  assert.equal(printDocs[0].kind, "sale");
  assert.equal(printDocs[0].header.name, "FARMACIA");
  assert.equal(printDocs[0].header.rif, "J-1");
  assert.equal(printDocs[0].title, "");
  // El codigo de barra se agrega al nombre del producto; sin codigo queda igual.
  assert.equal(printDocs[0].items[0].description, "[7591234567890] PARACETAMOL 500MG");
  assert.equal(printDocs[0].items[1].description, "SIN CODIGO");
});

test("runOrderFallback: no reintenta si el fallo no fue de transporte y conserva el ordenId inicial", async () => {
  let submits = 0;
  const outcome = await runOrderFallback({
    header: { name: "F", rif: "J-1" },
    order: { medications: [{ quantity: 1, price: 2 }] },
    initialResult: { ordenId: "o-init" },
    transportFailed: false,
    saleType: "digital",
    sessionId: "s1",
    submitOrder: async () => { submits += 1; return { ordenId: "should-not-run" }; },
    print: async () => ({ printed: true, via: "usb" }),
  });
  assert.equal(submits, 0);
  assert.equal(outcome.ordenId, "o-init");
  assert.equal(outcome.fiscalFallback, true);
});

test("runOrderFallback: sin papel NO se envía la orden y no hay ordenId (S4)", async () => {
  const submitCalls = [];
  const outcome = await runOrderFallback({
    header: { name: "F", rif: "J-1" },
    order: { medications: [{ quantity: 1, price: 2 }] },
    initialResult: { ordenId: "o-init" },
    transportFailed: true,
    saleType: "digital",
    sessionId: "s1",
    submitOrder: async (order) => {
      submitCalls.push(order);
      return { ordenId: "nope" };
    },
    print: async () => ({ printed: false, via: "usb", error: "sin gesto de usuario" }),
  });
  assert.equal(outcome.printError, "sin gesto de usuario");
  assert.equal(outcome.printed, false, "la impresion no salio");
  assert.equal(submitCalls.length, 0, "sin papel no hay venta: no se envia la orden");
  assert.equal(outcome.ordenId, "", "no se reporta una orden que no existe");
});

// --- Reimpresion de factura (POS80) ---

test("buildSaleReprintTicket: reusa numero de control, fecha y total del comprobante original", () => {
  const order = {
    id: "o1",
    date: "2026-09-10T15:30:45.000Z",
    rate: RATE,
    medications: [
      { quantity: 1, price: 10.44, name: "A", barCode: "7591234567890" },
      { quantity: 2, price: 3.33, name: "B" },
    ],
    payments: [{ method: "cash", amount: 100, currency: "VES" }],
    facturacion: {
      numero_control: "POS80-000000000123",
      resp: { numerocontrol: "00009876", fecha: "2026-09-10T15:30:45.000Z" },
    },
  };
  const ticket = buildSaleReprintTicket({ name: "FARMACIA", rif: "J-1" }, order);
  assert.equal(ticket.kind, "sale");
  assert.equal(ticket.title, "");
  assert.equal(ticket.controlNumber, "POS80-000000000123");
  // Mismo formato de fecha local que la impresion original (DD/MM/YYYY HH:mm).
  const d = new Date("2026-09-10T15:30:45.000Z");
  const p = (n) => String(n).padStart(2, "0");
  assert.equal(
    ticket.date,
    `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`,
  );
  assert.equal(ticket.items[0].description, "[7591234567890] A");
  // El total es el mismo que la impresion original (misma matematica de money.ts).
  assert.equal(ticket.total, buildFallbackInvoice(order).total);
});

test("buildSaleReprintTicket: cae a resp.numerocontrol y al id si falta numero_control", () => {
  const base = {
    id: "o2",
    date: "2026-09-10T15:30:45.000Z",
    rate: RATE,
    medications: [{ quantity: 1, price: 5, name: "A" }],
  };
  const fromResp = buildSaleReprintTicket({ name: "F", rif: "J-1" }, {
    ...base,
    facturacion: { resp: { numerocontrol: "00009999" } },
  });
  assert.equal(fromResp.controlNumber, "00009999");
  // Comprobante "No Fiscal" del fallback: numeroControl camelCase.
  const fromFallback = buildSaleReprintTicket({ name: "F", rif: "J-1" }, {
    ...base,
    facturacion: { numeroControl: "POS80-000000000777", fecha: "2026-09-10T15:30:45.000Z" },
  });
  assert.equal(fromFallback.controlNumber, "POS80-000000000777");
  const fromId = buildSaleReprintTicket({ name: "F", rif: "J-1" }, {
    ...base,
    facturacion: null,
  });
  assert.equal(fromId.controlNumber, "o2");
});

// --- C3: Z persistence retry via createZReport on the fallback path ---

test("runZReportFallback: reintenta createZReport con el Z sintetizado y registra el marcador persistido", async () => {
  const calls = [];
  const recorded = [];
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [
      { controlNumber: "A-1", totalVes: 100 },
      { controlNumber: "A-2", totalVes: 50 },
    ],
    initialResult: { success: false, report: null },
    createZReport: async (pharmacyId, payload) => {
      calls.push({ pharmacyId, payload });
      return { success: true, report: { fiscalDate: "2026-09-10", zNumber: 999 } };
    },
    print: async () => ({ printed: true, via: "browser" }),
    record: (marker) => { recorded.push(marker); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pharmacyId, "PH1");
  assert.equal(typeof calls[0].payload.z_number, "number");
  assert.match(calls[0].payload.fiscal_serial, /^PH1-\d{4}-\d{2}-\d{2}-\d+$/);
  assert.match(calls[0].payload.fiscal_date, /^\d{4}-\d{2}-\d{2}$/);
  // Sin `invoices`: el backend deriva rango y bloque documental de las facturas reales.
  assert.equal("invoices" in calls[0].payload, false);
  assert.equal(outcome.report.zNumber, 999);
  assert.equal(outcome.fallback.fallback, true);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].zNumber, 999);
  assert.equal(recorded[0].fiscalDate, "2026-09-10");
});

test("runZReportFallback: si el primer intento ya devolvio el Z, no se re-registra sintetico", async () => {
  const calls = [];
  const recorded = [];
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [],
    initialResult: { success: true, report: { fiscalDate: "2026-10-19", zNumber: 128 } },
    createZReport: async (pharmacyId, payload) => {
      calls.push(payload);
      return { success: true, report: { fiscalDate: "2026-10-19", zNumber: 999 } };
    },
    print: async () => ({ printed: true, via: "jspdf" }),
    record: (marker) => { recorded.push(marker); },
  });
  // Un Z real no se pisa con los identificadores sinteticos del fallback.
  assert.equal(calls.length, 0);
  assert.equal(outcome.persisted, true);
  assert.equal(outcome.report.zNumber, 128);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].zNumber, 128);
});

test("runZReportFallback: si el reintento falla, el Z NO se marca como registrado", async () => {
  const recorded = [];
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [],
    initialResult: { success: false, report: null },
    createZReport: async () => { throw new Error("transporte caido"); },
    print: async () => ({ printed: true, via: "jspdf" }),
    record: (marker) => { recorded.push(marker); },
  });
  assert.equal(outcome.report, null);
  assert.equal(outcome.persisted, false);
  // El marcador local alimenta el historial: afirmar un Z que no existe es
  // justamente lo que dejo pasar el incidente de DETODOFARMACY (Z impreso,
  // libro vacio, nadie se entera).
  assert.equal(recorded.length, 0);
});

test("runZReportFallback: un rechazo del backend se reporta con su motivo, no como exito", async () => {
  const recorded = [];
  const prints = [];
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [{ controlNumber: "A-1", totalVes: 100 }],
    initialResult: { success: false, report: null },
    createZReport: async () => ({
      success: false,
      statusCode: 409,
      message: "Ya existe un reporte Z que cubre este período (fiscal_date <= 2026-10-19)",
      report: null,
    }),
    print: async () => { prints.push("ticket"); return { printed: true, via: "jspdf" }; },
    record: (marker) => { recorded.push(marker); },
  });
  // El ticket fisico se imprime igual: es la evidencia del cierre.
  assert.equal(prints.length, 1);
  assert.equal(outcome.persisted, false);
  assert.match(outcome.persistError, /Ya existe un reporte Z/);
  assert.equal(recorded.length, 0);
});

test("runZReportFallback: reconcilia contra el backend cuando la escritura queda ambigua", async () => {
  const recorded = [];
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [],
    initialResult: { success: false, report: null },
    // La escritura pudo completarse y perderse la respuesta (timeout de red).
    createZReport: async () => { throw new Error("timeout"); },
    findPersistedZ: async ({ fiscalDate, zNumber }) => ({ fiscalDate, zNumber }),
    print: async () => ({ printed: true, via: "jspdf" }),
    record: (marker) => { recorded.push(marker); },
  });
  assert.equal(outcome.persisted, true);
  assert.equal(outcome.reconciled, true);
  assert.equal(outcome.report.zNumber, outcome.fallback.z_number);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].zNumber, outcome.fallback.z_number);
});

test("runZReportFallback: si la reconciliacion no encuentra el Z, sigue siendo fallo", async () => {
  const outcome = await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [],
    initialResult: { success: false, report: null },
    createZReport: async () => { throw new Error("timeout"); },
    findPersistedZ: async () => null,
    print: async () => ({ printed: true, via: "jspdf" }),
    record: () => {},
  });
  assert.equal(outcome.persisted, false);
  assert.match(outcome.persistError, /timeout|no se pudo/i);
});

test("persistFallbackZ: reintenta el registro sin reimprimir el ticket", async () => {
  const calls = [];
  const fallback = buildFallbackZReport({
    now: new Date("2026-10-20T01:42:56.000Z"),
    pharmacyId: "PH1",
  });
  const result = await persistFallbackZ({
    pharmacyId: "PH1",
    fallback,
    createZReport: async (pharmacyId, payload) => {
      calls.push({ pharmacyId, payload });
      return {
        success: true,
        report: { zNumber: payload.z_number, fiscalDate: payload.fiscal_date },
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.z_number, fallback.z_number);
  assert.equal(calls[0].payload.fiscal_date, "2026-10-19");
  assert.equal(result.persisted, true);
  assert.equal(result.report.zNumber, fallback.z_number);
});

// --- Sin marcas fiscales en el papel (todos los documentos de la POS80) ---

test("runZReportFallback: el reporte Z impreso no menciona 'no fiscal'", async () => {
  let ticket = null;
  await runZReportFallback({
    header: { name: "F", rif: "J-1" },
    pharmacyId: "PH1",
    sessionInvoices: [{ controlNumber: "A-1", totalVes: 100 }],
    initialResult: { success: true, report: { fiscalDate: "2026-10-19", zNumber: 128 } },
    createZReport: async () => ({ success: true, report: null }),
    print: async (doc) => { ticket = doc; return { printed: true, via: "usb" }; },
    record: () => {},
  });
  assert.equal(ticket.kind, "report");
  assert.equal(ticket.title, "REPORTE Z");
  const text = Buffer.from(renderNoFiscalTicket(ticket)).toString("latin1");
  assert.ok(text.includes("REPORTE Z"), "el corte se sigue identificando como Z");
  assertSinMarcasFiscales(text);
});

// --- C4: note persistence retry on the fallback path ---

test("runNoteFallback: reintenta createNotaCredito con tracking y control sintetizados", async () => {
  const calls = [];
  const note = await runNoteFallback({
    header: { name: "F", rif: "J-1" },
    payload: {
      id_pharmacy: "PH1",
      tracking_id: "original",
      numero_control_interno: "INT-1",
    },
    createNote: async (payload) => { calls.push(payload); return { success: true }; },
    print: async () => ({ printed: true, via: "browser" }),
    affectedDocument: "F-1",
    total: 12.5,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id_pharmacy, "PH1");
  assert.equal(calls[0].tracking_id, note.tracking_id);
  assert.equal(calls[0].numero_control_interno, note.numero_control);
  assert.equal(note.url_pdf, null);
  assert.equal(note.fiscal_success, false);
});

test("runNoteFallback: la nota de credito impresa no menciona 'no fiscal'", async () => {
  let ticket = null;
  await runNoteFallback({
    header: { name: "F", rif: "J-1" },
    payload: { id_pharmacy: "PH1", factura_id: "F-1" },
    createNote: async () => ({ success: true }),
    print: async (doc) => { ticket = doc; return { printed: true, via: "usb" }; },
    affectedDocument: "F-1",
    total: 12.5,
    customerName: "Cliente General",
    customerDoc: "V-00000000",
  });
  assert.equal(ticket.kind, "credit-note");
  assert.equal(ticket.title, "NOTA DE CREDITO");
  const text = Buffer.from(renderNoFiscalTicket(ticket)).toString("latin1");
  assert.ok(text.includes("NOTA DE CREDITO"), "la nota se sigue identificando como nota de credito");
  assert.ok(text.includes("Afecta: F-1"), "conserva el documento afectado");
  assertSinMarcasFiscales(text);
});

test("runNoteFallback: cubre el reintento TFHKA y no propaga un reintento fallido", async () => {
  let attempts = 0;
  const note = await runNoteFallback({
    header: { name: "F", rif: "J-1" },
    payload: { id_pharmacy: "PH1", factura_id: "F-1" },
    createNote: async () => { attempts += 1; throw new Error("tfhka caido"); },
    print: async () => ({ printed: true, via: "jspdf" }),
    affectedDocument: "F-1",
    total: 3,
  });
  assert.equal(attempts, 1);
  assert.equal(note.fiscal_error, FALLBACK_NOTE_ERROR);
  assert.equal(typeof note.numero_control, "string");
});

// S1: cuando la factura del listado trae su desglose fiscal (sin líneas), el Z y
// el X usan base/exento/IVA reales en vez de asumir todo gravado con IVA 0.
test("buildFallbackZReport usa el desglose fiscal de la factura cuando no hay líneas (S1)", () => {
  const z = buildFallbackZReport({
    sessionInvoices: [
      {
        controlNumber: "A-1",
        totalVes: 166,
        baseImponibleVes: 100,
        totalExentoVes: 50,
        ivaMontoVes: 16,
        lines: [],
      },
    ],
    pharmacyId: "PH1",
  });
  assert.equal(z.total_sales, 166);
  assert.equal(z.taxed_sales, 100);
  assert.equal(z.exempt_sales, 50);
  assert.equal(z.iva_monto, 16);
  assert.equal(z.igtf_monto, 0);
});

test("buildFallbackZReport: el IGTF de la factura se usa tal cual y no se recalcula", () => {
  const z = buildFallbackZReport({
    sessionInvoices: [
      {
        controlNumber: "A-2",
        totalVes: 120,
        baseImponibleVes: 100,
        totalExentoVes: 0,
        ivaMontoVes: 16,
        igtfMontoVes: 4,
        lines: [],
      },
    ],
    pharmacyId: "PH1",
  });
  assert.equal(z.total_sales, 120);
  assert.equal(z.taxed_sales, 100);
  assert.equal(z.iva_monto, 16);
  assert.equal(z.igtf_monto, 4);
});

