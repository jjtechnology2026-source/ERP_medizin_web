import test from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqliteDriver } from "./db/driver.ts";
import { migrate } from "./db/migrate.ts";
import { saveAgent } from "./repos/agent-cache.ts";
import { isSupervisorApproval, requireOfflinePin } from "./pin.ts";
import { classifySyncOutcome, negativeStockGuard, sellGate } from "./stock.ts";

// Dominio de stock efectivo, controlados y topes anti abuso (S5, S11 / casos D7,
// D8, E1, E2, E7, R12-topes de `odd/tasks/pos-offline-desktop.md`).
//
// Este modulo es PURO: no abre la base, no lee la red y no mira el reloj. Recibe
// el stock efectivo ya calculado (`stock_server` - ventas locales pendientes,
// §6.1) y devuelve la decision de vender.

/* ------------------------------------------------------------------ */
/* Sell gate: controlados, stock 0 offline y confirmacion explicita    */
/* ------------------------------------------------------------------ */

// D7: el controlado nunca se vende por debajo de 1 unidad. Ni online ni offline, y
// no hay confirmacion que lo habilite: el libro de controlados no admite inventario
// negativo (§6.3).
test("un controlado con stock efectivo 0 se bloquea online y offline, sin confirmacion (D7)", () => {
  for (const offline of [true, false]) {
    const gate = sellGate({
      isControlled: true,
      effectiveStock: 0,
      offline,
      zeroConfirmed: false,
    });

    assert.deepEqual(gate, {
      allowed: false,
      requiresConfirmation: false,
      reason: "controlled_without_stock",
    });
  }

  // Ni siquiera con la confirmacion que si habilita a un no controlado.
  assert.deepEqual(
    sellGate({
      isControlled: true,
      effectiveStock: 0,
      offline: true,
      zeroConfirmed: true,
    }),
    { allowed: false, requiresConfirmation: false, reason: "controlled_without_stock" },
  );

  // Y tambien con stock negativo ya acumulado en el turno.
  assert.deepEqual(
    sellGate({
      isControlled: true,
      effectiveStock: -3,
      offline: false,
      zeroConfirmed: true,
    }),
    { allowed: false, requiresConfirmation: false, reason: "controlled_without_stock" },
  );
});

// D7 en su otra mitad: con al menos una unidad disponible el controlado se vende
// como cualquier otro producto.
test("un controlado con stock disponible se vende sin confirmacion (D7)", () => {
  for (const offline of [true, false]) {
    assert.deepEqual(
      sellGate({ isControlled: true, effectiveStock: 1, offline, zeroConfirmed: false }),
      { allowed: true, requiresConfirmation: false, reason: "ok" },
    );
  }
});

// E1/E7: sin red y con stock efectivo 0 la venta es posible, pero solo con
// confirmacion explicita del cajero. Mientras no confirme, no esta permitida.
test("offline con stock efectivo 0 pide confirmacion explicita (E1)", () => {
  assert.deepEqual(
    sellGate({ isControlled: false, effectiveStock: 0, offline: true, zeroConfirmed: false }),
    { allowed: false, requiresConfirmation: true, reason: "needs_zero_confirmation" },
  );
});

// E7: si las ventas locales del turno ya dejaron el stock efectivo en negativo,
// el aviso y la confirmacion son los mismos que en 0.
test("offline con stock efectivo negativo pide la misma confirmacion (E7)", () => {
  assert.deepEqual(
    sellGate({ isControlled: false, effectiveStock: -2, offline: true, zeroConfirmed: false }),
    { allowed: false, requiresConfirmation: true, reason: "needs_zero_confirmation" },
  );
});

// E1: con la confirmacion explicita la venta se permite y queda de origen offline;
// la confirmacion no se vuelve a pedir para esa linea.
test("offline con stock 0 y confirmacion explicita permite la venta (E1)", () => {
  assert.deepEqual(
    sellGate({ isControlled: false, effectiveStock: 0, offline: true, zeroConfirmed: true }),
    { allowed: true, requiresConfirmation: false, reason: "ok" },
  );
});

// E7: con stock efectivo positivo no hay nada que confirmar.
test("offline con stock efectivo positivo vende sin confirmacion (E7)", () => {
  assert.deepEqual(
    sellGate({ isControlled: false, effectiveStock: 3, offline: true, zeroConfirmed: false }),
    { allowed: true, requiresConfirmation: false, reason: "ok" },
  );
});

// S2/S5: con red el que decide es el servidor (el descuento real es suyo), asi que
// la puerta local no bloquea por stock.
test("online permite vender con stock 0 o negativo, salvo controlado sin stock (S2)", () => {
  for (const effectiveStock of [0, -7]) {
    assert.deepEqual(
      sellGate({ isControlled: false, effectiveStock, offline: false, zeroConfirmed: false }),
      { allowed: true, requiresConfirmation: false, reason: "ok" },
    );
  }
});

// D8: sin snapshot local no hay stock efectivo que valga. El POS no puede tratar
// "no se" como "hay 0" y ofrecer la confirmacion: tiene que forzar la busqueda del
// producto. Se senala con un stock efectivo no numerico.
test("sin datos de catalogo la venta se bloquea pidiendo busqueda, no confirmacion (D8)", () => {
  for (const effectiveStock of [Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      sellGate({ isControlled: false, effectiveStock, offline: true, zeroConfirmed: true }),
      { allowed: false, requiresConfirmation: false, reason: "catalog_missing" },
    );
  }
});

/* ------------------------------------------------------------------ */
/* Topes anti abuso por terminal (§6.3, caso R12)                      */
/* ------------------------------------------------------------------ */

const MENSAJE_TOPE =
  "Se alcanzó el tope de ventas con stock negativo del turno: necesita PIN de supervisor para continuar.";

const AGENTE_PIN = "agente-1";
const PIN = "1234";
const PIN_T0 = "2026-01-01T10:00:00.000Z";
const ITERATIONS = 210_000;
const SALT = Buffer.from("sal-de-16-bytesX", "utf8");

function verifierFor(pin = PIN) {
  const hash = pbkdf2Sync(pin, SALT, ITERATIONS, 32, "sha256");
  return `pbkdf2-sha256$${ITERATIONS}$${SALT.toString("base64")}$${hash.toString("base64")}`;
}

async function aprobacionDeSupervisor(t) {
  const dir = await mkdtemp(join(tmpdir(), "pos-offline-stock-pin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const driver = await openSqliteDriver(join(dir, "pos.db"));
  migrate(driver);
  t.after(() => {
    try {
      driver.close();
    } catch {
      // ya cerrada
    }
  });

  saveAgent(driver, {
    id: AGENTE_PIN,
    name: "Marta Rojas",
    role: "cajera",
    permits: ["venta"],
    pinHash: verifierFor(),
    cachedAt: PIN_T0,
  });

  return requireOfflinePin(driver, AGENTE_PIN, PIN, PIN_T0);
}

// R12: el tope por defecto es 3 ventas con negativo en el turno. Tres entran, la
// cuarta bloquea; el abuso tiene firma estadistica, no una sola venta.
test("el tope de negativos por defecto es 3 ventas en el turno (R12)", () => {
  assert.deepEqual(negativeStockGuard({ negativesInTurn: 3, totalSalesInTurn: 100 }), {
    blocked: false,
    reason: "ok",
  });

  assert.deepEqual(negativeStockGuard({ negativesInTurn: 4, totalSalesInTurn: 100 }), {
    blocked: true,
    reason: "max_negatives",
    message: MENSAJE_TOPE,
  });
});

// R12: el tope por defecto es 15 % del turno. Con 20 ventas, 3 negativos (15 %) es
// el limite; con 10 ventas, esos mismos 3 negativos ya son el 30 % y bloquean por
// proporcion antes de llegar al tope de conteo.
test("el tope de proporcion por defecto es 15 % del turno (R12)", () => {
  assert.deepEqual(negativeStockGuard({ negativesInTurn: 3, totalSalesInTurn: 20 }), {
    blocked: false,
    reason: "ok",
  });

  assert.deepEqual(negativeStockGuard({ negativesInTurn: 3, totalSalesInTurn: 10 }), {
    blocked: true,
    reason: "max_ratio",
    message: MENSAJE_TOPE,
  });
});

// R12: un turno sin ventas no tiene proporcion. El guard no divide por cero y la
// proporcion no puede bloquear porque no existe.
test("un turno sin ventas no divide por cero ni bloquea por proporcion (R12)", () => {
  assert.deepEqual(negativeStockGuard({ negativesInTurn: 0, totalSalesInTurn: 0 }), {
    blocked: false,
    reason: "ok",
  });
});

// R12: los topes son parametros de la terminal, no constantes clavadas.
test("los topes son configurables por terminal (R12)", () => {
  assert.deepEqual(
    negativeStockGuard({ negativesInTurn: 2, totalSalesInTurn: 10, maxNegatives: 1 }),
    { blocked: true, reason: "max_negatives", message: MENSAJE_TOPE },
  );

  assert.deepEqual(
    negativeStockGuard({ negativesInTurn: 3, totalSalesInTurn: 10, maxNegatives: 10, maxRatio: 0.5 }),
    { blocked: false, reason: "ok" },
  );

  assert.deepEqual(
    negativeStockGuard({ negativesInTurn: 6, totalSalesInTurn: 10, maxNegatives: 10, maxRatio: 0.5 }),
    { blocked: true, reason: "max_ratio", message: MENSAJE_TOPE },
  );
});

// §6.3: cuando se cruzan los dos topes gana el de conteo, que es el que el cajero
// puede contar en pantalla.
test("si se cruzan los dos topes, el motivo es el de conteo (R12)", () => {
  assert.deepEqual(negativeStockGuard({ negativesInTurn: 9, totalSalesInTurn: 10 }), {
    blocked: true,
    reason: "max_negatives",
    message: MENSAJE_TOPE,
  });
});

// Un contador corrupto no puede habilitar ventas: el guard falla cerrado con un
// error explicito en lugar de decidir con basura.
test("cuentas invalidas en el guard fallan explicitamente (R12)", () => {
  assert.throws(() => negativeStockGuard({ negativesInTurn: -1, totalSalesInTurn: 10 }), /negativesInTurn/i);
  assert.throws(() => negativeStockGuard({ negativesInTurn: 1, totalSalesInTurn: -10 }), /totalSalesInTurn/i);
  assert.throws(
    () => negativeStockGuard({ negativesInTurn: 1.5, totalSalesInTurn: 10 }),
    /negativesInTurn/i,
  );
  assert.throws(
    () => negativeStockGuard({ negativesInTurn: 1, totalSalesInTurn: 10, maxRatio: 2 }),
    /maxRatio/i,
  );
});

// S18/D3: el booleano suelto ya no levanta el tope. La aprobación solo vale si
// sale del gate de PIN (`requireOfflinePin`) con su marca interna.
test("el booleano supervisorApproved no levanta el tope anti abuso (S18, D3)", () => {
  for (const supervisorApproved of [true, false, undefined]) {
    assert.deepEqual(
      negativeStockGuard({ negativesInTurn: 4, totalSalesInTurn: 100, supervisorApproved }),
      { blocked: true, reason: "max_negatives", message: MENSAJE_TOPE },
    );
  }
});

// S18/D3: un objeto plano que imita la forma de la aprobación no sirve: no
// tiene la marca interna que solo puede crear el gate de PIN.
test("un objeto plano que imita la aprobación no levanta el tope anti abuso (S18, D3)", () => {
  const falsa = Object.freeze({
    agentId: AGENTE_PIN,
    approvedAt: PIN_T0,
    ok: true,
    code: "ok",
    supervisorApproval: true,
  });

  assert.deepEqual(
    negativeStockGuard({
      negativesInTurn: 4,
      totalSalesInTurn: 100,
      supervisorApproved: falsa,
    }),
    { blocked: true, reason: "max_negatives", message: MENSAJE_TOPE },
  );
});

// S18/D3: la aprobación que emite un PIN correcto sí levanta el tope anti abuso.
test("la aprobación emitida por requireOfflinePin levanta el tope anti abuso (S18, D3)", async (t) => {
  const check = await aprobacionDeSupervisor(t);

  assert.equal(check.ok, true);
  assert.equal(isSupervisorApproval(check.approval), true);

  assert.deepEqual(
    negativeStockGuard({
      negativesInTurn: 4,
      totalSalesInTurn: 100,
      supervisorApproved: check.approval,
    }),
    { blocked: false, reason: "supervisor_override" },
  );

  // Un guard que no estaba bloqueado no cambia por la aprobación.
  assert.deepEqual(
    negativeStockGuard({
      negativesInTurn: 1,
      totalSalesInTurn: 100,
      supervisorApproved: check.approval,
    }),
    { blocked: false, reason: "ok" },
  );
});

/* ------------------------------------------------------------------ */
/* Clasificacion del resultado del confirm (S11, §7.3)                 */
/* ------------------------------------------------------------------ */

// S11/§7.3: el confirm devuelve el estado real de la orden. `applied` es la venta
// sincronizada sin novedad.
test("applied se clasifica como synced (S11)", () => {
  assert.equal(classifySyncOutcome({ status: "applied" }), "synced");
});

// S11/E2: la venta cobrada sin stock en el servidor se aplica igual, con negativo
// auditado. Es un incidente, NO un conflicto: el medicamento ya salio y la plata ya
// esta en el cajon.
test("rejected_no_stock se clasifica como incidente, nunca como conflicto (S11, E2)", () => {
  const outcome = classifySyncOutcome({ status: "rejected_no_stock" });

  assert.equal(outcome, "synced_incident");
  assert.notEqual(outcome, "conflict");
});

// §7.4: un conflicto real (catalogo cambiado, producto desactivado, sesion ajena)
// se resuelve con una persona.
test("conflict se clasifica como conflicto para la bandeja (§7.4)", () => {
  assert.equal(classifySyncOutcome({ status: "conflict" }), "conflict");
});

// §7.3: `pending` no es un resultado final. Clasificarlo seria mentir sobre una
// operacion que todavia no termino, asi que se rechaza en vez de inventar un valor.
test("pending no se clasifica: el confirm todavia no es final (§7.3)", () => {
  assert.throws(() => classifySyncOutcome({ status: "pending" }), /pendiente|final/i);
});
