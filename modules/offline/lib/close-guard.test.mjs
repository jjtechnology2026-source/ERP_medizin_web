import test from "node:test";
import assert from "node:assert/strict";

import { CLOSE_REASON_LABELS, canClose, closeGuard, closeRefusalMessage } from "./close-guard.ts";

// Bloqueos del cierre de caja offline (S4 / casos C1, C9 de
// `odd/tasks/pos-offline-desktop.md` y §11 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// El orden de las razones es el de §11 — outbox con pendientes, ventas con stock
// negativo sin conteo del lote, Z pendiente de registro — y los conflictos van
// despues porque son un subconjunto de los pendientes que necesita a una persona.
// `offline` va ultimo y es absoluto: cerrar siempre exige red (S4).

const LIMPIO = {
  pending: 0,
  conflicts: 0,
  uncountedNegatives: 0,
  zPending: 0,
  offline: false,
};

test("un turno sin pendientes y con red puede cerrar (§11)", () => {
  assert.deepEqual(closeGuard(LIMPIO), { canClose: true, reasons: [] });
});

// C1: el cierre con pendientes de sincronizar queda bloqueado con su detalle.
test("el outbox con pendientes bloquea el cierre (C1)", () => {
  assert.deepEqual(closeGuard({ ...LIMPIO, pending: 3 }), {
    canClose: false,
    reasons: ["pending"],
  });
});

test("un lote con stock negativo sin conteo fisico bloquea el cierre (§6.3)", () => {
  assert.deepEqual(closeGuard({ ...LIMPIO, uncountedNegatives: 1 }), {
    canClose: false,
    reasons: ["uncounted-negatives"],
  });
});

// C9: el Z impreso y no registrado se sube antes de cerrar.
test("un Z pendiente de registro bloquea el cierre (C9)", () => {
  assert.deepEqual(closeGuard({ ...LIMPIO, zPending: 1 }), {
    canClose: false,
    reasons: ["z-pending"],
  });
});

test("un conflicto sin resolver bloquea el cierre y pide una persona (H4)", () => {
  assert.deepEqual(closeGuard({ ...LIMPIO, pending: 1, conflicts: 1 }), {
    canClose: false,
    reasons: ["pending", "conflicts"],
  });
});

// S4: sin red no se cierra nada, ni aunque el turno este impecable.
test("sin red no se cierra aunque todo lo demas este limpio (S4)", () => {
  assert.deepEqual(closeGuard({ ...LIMPIO, offline: true }), {
    canClose: false,
    reasons: ["offline"],
  });
});

// §11 fija el orden exacto: cambiar el orden cambia lo que el cajero lee primero.
test("el orden de las razones es el de §11 y offline va ultimo (C1)", () => {
  const resultado = closeGuard({
    pending: 2,
    conflicts: 1,
    uncountedNegatives: 4,
    zPending: 1,
    offline: true,
  });

  assert.deepEqual(resultado, {
    canClose: false,
    reasons: ["pending", "uncounted-negatives", "z-pending", "conflicts", "offline"],
  });
});

// Un contador corrupto no puede habilitar el cierre.
test("un contador que no es entero no negativo lanza (§5)", () => {
  for (const roto of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => closeGuard({ ...LIMPIO, pending: roto }), /pending/);
    assert.throws(() => closeGuard({ ...LIMPIO, conflicts: roto }), /conflicts/);
    assert.throws(() => closeGuard({ ...LIMPIO, uncountedNegatives: roto }), /uncountedNegatives/);
    assert.throws(() => closeGuard({ ...LIMPIO, zPending: roto }), /zPending/);
  }
});

// `canClose(summary, openConflicts, uncountedNegatives)` es la firma que usan las
// pantallas de caja: mismo veredicto que `closeGuard`, sin dos verdades.
test("canClose coincide con closeGuard en los cinco bloqueos (C1, S4)", () => {
  const casos = [
    [{ pending: 0, zPending: 0, offline: false }, 0, 0],
    [{ pending: 5, zPending: 0, offline: false }, 0, 0],
    [{ pending: 0, zPending: 2, offline: false }, 0, 0],
    [{ pending: 0, zPending: 0, offline: false }, 2, 0],
    [{ pending: 0, zPending: 0, offline: false }, 0, 3],
    [{ pending: 0, zPending: 0, offline: true }, 0, 0],
    [{ pending: 1, zPending: 1, offline: true }, 1, 1],
  ];

  for (const [summary, conflictos, negativos] of casos) {
    assert.deepEqual(
      canClose(summary, conflictos, negativos),
      closeGuard({
        pending: summary.pending,
        conflicts: conflictos,
        uncountedNegatives: negativos,
        zPending: summary.zPending,
        offline: summary.offline,
      }),
      `caso: ${JSON.stringify({ summary, conflictos, negativos })}`,
    );
  }
});

// La pantalla necesita una frase por razon; ninguna puede quedar vacia ni
// tecnica (el cajero no lee "outbox").
test("cada razon del bloqueo tiene su texto para el cajero (§11)", () => {
  for (const razon of ["pending", "uncounted-negatives", "z-pending", "conflicts", "offline"]) {
    const texto = CLOSE_REASON_LABELS[razon];

    assert.equal(typeof texto, "string");
    assert.ok(texto.length > 10, `texto demasiado corto: ${razon}`);
    assert.ok(!/outbox/i.test(texto), `texto tecnico para el cajero: ${razon}`);
  }
});

// C1: cuando el cierre esta bloqueado, la accion se rechaza con el texto exacto
// de cada razon; si se puede cerrar no hay texto de rechazo.
test("closeRefusalMessage arma el rechazo con las razones exactas (C1)", () => {
  assert.equal(closeRefusalMessage(closeGuard(LIMPIO)), null);

  const rechazo = closeRefusalMessage(
    closeGuard({ ...LIMPIO, pending: 2, zPending: 1, conflicts: 1, offline: true }),
  );

  assert.equal(
    rechazo,
    [
      CLOSE_REASON_LABELS.pending,
      CLOSE_REASON_LABELS["z-pending"],
      CLOSE_REASON_LABELS.conflicts,
      CLOSE_REASON_LABELS.offline,
    ].join(" "),
  );
});
