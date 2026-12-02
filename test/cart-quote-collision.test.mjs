/**
 * Guardar un presupuesto no puede envenenar el carrito que lo generó.
 *
 * El id del carrito ES la clave primaria de la fila de `orders`, y guardar una
 * cotización (o una nota de entrega) ya escribe esa fila. Antes, el cajero
 * guardaba el presupuesto y seguía usando el MISMO carrito; al cobrar, el
 * `INSERT INTO orders` chocaba con la cotización y el backend respondía 500
 * "Failed to insert orders" (SurrealDB: `Database record ... already exists`).
 * Como la máquina fiscal imprime ANTES de persistir, el comprobante quedaba en
 * la mano del cliente y la venta no existía: el caso 00030042 del 2026-12-02.
 *
 * Este archivo fija las dos mitades del arreglo con el store REAL:
 *  1. el id del carrito es un ULID (no `Date.now()`), y
 *  2. guardar el documento derivado estrena id, así que la venta usa una clave
 *     que nadie escribió todavía.
 *
 * Contra-prueba incluida: si el id ya está ocupado, la venta se rechaza. Sin
 * eso, el test podría pasar por un doble permisivo en vez de por el arreglo.
 *
 * Run: npm run test:cart-quote
 */
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";

import {
  resetCashierServiceMock,
  cashierAccountantService,
} from "./fixtures/cashier-service-mock.mjs";
import fiscalPrinterClient from "../modules/cash-register/api/fiscal-printer-client.ts";
import { __resetChannelMemory } from "../modules/cash-register/lib/channel-detect.ts";
import { useAuthStore } from "../modules/auth/store/useAuthStore.ts";
import { useCurrentOrderStore } from "../modules/cash-register/store/current-order.store.ts";
import { useCurrencyStore } from "../modules/core/store/currency.store.ts";
import { useCashierWorkflowStore } from "../modules/cash-register/store/cashier-workflow.store.ts";

const SESSION = {
  id: "ses-1",
  cashBoxId: "caja-1",
  cashBoxName: "Caja 1",
  approvalStatus: "approved",
};

/**
 * Lo que ya existe en `orders`. El doble de `submitOrder` rechaza un id que ya
 * esté acá igual que SurrealDB: `Database record ... already exists`.
 */
const ordersTable = new Set();
/** Ids que el POS mandó a guardar como cotización. */
const quoteIds = [];
/** Órdenes que el POS intentó registrar como venta. */
const submittedIds = [];

const original = {
  submitOrder: cashierAccountantService.submitOrder,
  submitQuote: cashierAccountantService.submitQuote,
  submitDeliveryNote: cashierAccountantService.submitDeliveryNote,
  createInvoice: fiscalPrinterClient.createInvoice,
  getHealth: fiscalPrinterClient.getHealth,
  getPrinterStatus: fiscalPrinterClient.getPrinterStatus,
};

function alreadyExists(id) {
  const error = new Error("Failed to insert orders");
  // El backend devuelve el literal en el cuerpo del 500; el motivo real
  // (`orders:<id> already exists`) viaja en el cuerpo como texto.
  error.response = {
    status: 500,
    data: `Database record \`orders:\`${id}\`\` already exists`,
  };
  return error;
}

function cart() {
  const state = useCurrentOrderStore.getState();
  return state.orders[state.currentOrderIndex];
}

function fillCart({ code = "7591519002027", price = 2.6 } = {}) {
  const before = cart();
  assert.equal(before.medications.length, 0, "el carrito arranca vacio en cada caso");

  useCurrentOrderStore.getState().addMedication(
    { barCode: code, name: `MED ${code}`, price, quantity: 1, vat: 0, stock: 7 },
    1,
  );
  // Cliente real del caso 00030042.
  useCurrentOrderStore.setState((state) => ({
    orders: state.orders.map((order, index) =>
      index === state.currentOrderIndex
        ? {
            ...order,
            client: {
              ...order.client,
              documento: "V8298508",
              name: "CARLOS OSORIO",
              tipo_documento: "V",
            },
          }
        : order,
    ),
  }));

  return cart().id;
}

const store = () => useCashierWorkflowStore.getState();

beforeEach(() => {
  __resetChannelMemory();
  ordersTable.clear();
  quoteIds.length = 0;
  submittedIds.length = 0;

  resetCashierServiceMock({
    assignedCajaId: "caja-1",
    openSessions: [SESSION],
    cashBoxes: [{ id: "caja-1", name: "Caja 1" }],
  });

  useCurrencyStore.setState({ rate: 1, manualRate: 0, rateSource: "api" });
  useAuthStore.setState({
    profile: {
      id: "agent-1",
      name: "carlota",
      role: "agent",
      permits: [],
      pharmacyId: "PH-1",
      pharmacyName: "FarmaDeTodos Vista Mar",
      name_group: "DETODOFARMACY C.A",
      rif: "J-50843636-9",
      cajaId: "caja-1",
    },
  });
  useCashierWorkflowStore.setState({
    pharmacyId: "PH-1",
    activeSession: SESSION,
    fiscalAvailable: true,
    fiscalIssued: {},
    errorMessage: null,
    infoMessage: null,
    isSubmitting: false,
    lastQuoteNumber: null,
  });
  useCurrentOrderStore.getState().deleteAllOrders();

  // Servicio fiscal vivo: el canal de esta terminal es la máquina fiscal.
  fiscalPrinterClient.getHealth = async () => ({ status: "ok" });
  fiscalPrinterClient.getPrinterStatus = async () => ({ status: "ok" });
  fiscalPrinterClient.createInvoice = async (payload) => {
    const total = (payload?.items ?? []).reduce(
      (sum, item) => sum + Number(item.unit_price) * Number(item.quantity),
      0,
    );
    return { fiscal_number: "00030042", fiscal_serial: "Z7C7032744", total };
  };

  // Doble del backend: la clave es la del record de `orders`.
  cashierAccountantService.submitQuote = async (order) => {
    if (ordersTable.has(order.id)) throw alreadyExists(order.id);
    ordersTable.add(order.id);
    quoteIds.push(order.id);
    return { quoteNumber: "COT-1", ordenId: order.id };
  };
  cashierAccountantService.submitDeliveryNote = async (order) => {
    if (ordersTable.has(order.id)) throw alreadyExists(order.id);
    ordersTable.add(order.id);
    quoteIds.push(order.id);
    return { quoteNumber: "NE-1", ordenId: order.id };
  };
  cashierAccountantService.submitOrder = async (order) => {
    if (ordersTable.has(order.id)) throw alreadyExists(order.id);
    ordersTable.add(order.id);
    submittedIds.push(order.id);
    return {
      ordenId: order.id,
      facturacion: {
        success: true,
        numeroControl: order?.numeroControlInterno ?? null,
        urlPdf: null,
        error: null,
      },
    };
  };
});

after(() => {
  cashierAccountantService.submitOrder = original.submitOrder;
  cashierAccountantService.submitQuote = original.submitQuote;
  cashierAccountantService.submitDeliveryNote = original.submitDeliveryNote;
  fiscalPrinterClient.createInvoice = original.createInvoice;
  fiscalPrinterClient.getHealth = original.getHealth;
  fiscalPrinterClient.getPrinterStatus = original.getPrinterStatus;
});

test("guardar el presupuesto y cobrar el mismo carrito ya no choca con la cotización", async () => {
  const cartIdBefore = fillCart();

  const quote = await store().saveQuote();
  assert.notEqual(quote, null, "la cotización se guarda");
  assert.deepEqual(quoteIds, [cartIdBefore], "la cotización ocupa el id del carrito");

  const cartIdAfter = cart().id;
  assert.notEqual(cartIdAfter, cartIdBefore, "el carrito estrena id: el anterior ya es una fila de `orders`");
  assert.equal(store().infoMessage, "Cotización guardada");
  assert.equal(cart().medications.length, 1, "el carrito queda en pantalla con sus ítems");

  const sale = await store().registerSale("local");

  assert.notEqual(sale, null, "la venta se registra");
  assert.equal(store().errorMessage, null, "sin error: el INSERT no chocó");
  assert.deepEqual(submittedIds, [cartIdAfter], "la venta usa la clave nueva");
  assert.equal(submittedIds[0] === quoteIds[0], false, "venta y cotización son records distintos");
});

test("la nota de entrega hace lo mismo que la cotización", async () => {
  const cartIdBefore = fillCart();

  const note = await store().saveDeliveryNote();
  assert.notEqual(note, null);
  assert.deepEqual(quoteIds, [cartIdBefore]);
  assert.notEqual(cart().id, cartIdBefore);

  const sale = await store().registerSale("local");
  assert.notEqual(sale, null, "la nota de entrega no bloquea la venta posterior");
  assert.deepEqual(submittedIds, [cart().id]);
});

test("contra-prueba: con el id ya ocupado la venta se rechaza (el doble no es permisivo)", async () => {
  const cartId = fillCart();
  ordersTable.add(cartId); // el id ya lo escribió otra cosa

  const sale = await store().registerSale("local");

  assert.equal(sale, null, "no se registra una venta con una clave ya usada");
  assert.equal(submittedIds.length, 0);
  assert.match(store().errorMessage, /already exists/, "el motivo real llega a la cajera");
});
