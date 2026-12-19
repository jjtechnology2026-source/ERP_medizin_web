import test from "node:test";
import assert from "node:assert/strict";

import { openBaseDePrueba } from "../repos/testing.mjs";
import {
  backoffDelayMs,
  claim,
  enqueue,
  markConflict,
  markDone,
  markFailed,
  nextRunnable,
  pendingCount,
  rearmConflict,
  rearmStale,
  releaseBlocked,
} from "./engine.ts";

// Motor de outbox (S2, S6, S8 / casos A6, B3, B4, B6, C2, D12 de
// `odd/tasks/pos-offline-desktop.md`). Este motor NO habla con la red ni arma
// temporizadores: solo mueve filas. La orquestacion es de T7.

// Tope documentado del backoff exponencial de `markFailed` (engine.ts). Se repite
// aqui a proposito: si el motor cambia el tope, esta prueba tiene que cambiar.
const TOPE_BACKOFF_MS = 5 * 60 * 1000;

const T0 = "2026-01-01T10:00:00.000Z";
const S5 = "2026-01-01T10:00:05.000Z";
const UNA_HORA = "2026-01-01T11:00:00.000Z";

function venta(id, overrides = {}) {
  return {
    kind: "order.created",
    entityId: id,
    payload: { id },
    idempotencyKey: id,
    now: T0,
    ...overrides,
  };
}

// D12/A6: el mismo carrito cobrado dos veces (doble clic, reintento) es UNA fila
// del outbox, con la misma clave de idempotencia y el mismo seq.
test("enqueue dos veces con la misma idempotency_key deja una sola fila (D12, A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-idempotente");

  const primera = enqueue(driver, venta("ORD-0001"));
  const segunda = enqueue(driver, venta("ORD-0001"));

  assert.equal(segunda.seq, primera.seq);
  assert.deepEqual(segunda, primera);
  assert.equal(primera.state, "pending");
  assert.equal(primera.attempts, 0);
  assert.equal(primera.nextAttemptAt, null);
  assert.equal(primera.dependsOn, null);
  assert.deepEqual(primera.payload, { id: "ORD-0001" });
  assert.equal(pendingCount(driver), 1);

  // Distinta clave, otra fila.
  const otra = enqueue(driver, venta("ORD-0002"));
  assert.equal(otra.seq, primera.seq + 1);
  assert.equal(pendingCount(driver), 2);
});

// Una dependencia que no existe es un error de programacion, no una fila que
// queda bloqueada para siempre.
test("enqueue con una dependencia inexistente falla explicitamente (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-dependencia");

  assert.throws(() => enqueue(driver, venta("ORD-0001", { dependsOn: 999 })), /dependencia/i);
  assert.equal(pendingCount(driver), 0);
});

// C2 + §7.1: FIFO por seq. La fila 2 depende de la 3 (que todavia no esta hecha):
// nextRunnable NO puede devolver la 2, y devuelve la primera que si puede correr,
// en orden.
test("nextRunnable es FIFO y nunca devuelve una fila con la dependencia pendiente (C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-fifo");

  const primera = enqueue(driver, venta("ORD-0001"));
  const segunda = enqueue(driver, venta("ORD-0002"));
  const tercera = enqueue(driver, venta("ORD-0003"));

  // La segunda depende de la tercera (encadenado hacia adelante). `enqueue` no
  // acepta una dependencia que todavia no existe, asi que el escenario se arma
  // directo sobre la fila: lo que se prueba aqui es la lectura, no la escritura.
  driver.run("UPDATE outbox SET depends_on = ? WHERE seq = ?", [tercera.seq, segunda.seq]);

  const primeraCorrida = nextRunnable(driver, T0);
  assert.equal(primeraCorrida.seq, primera.seq);

  assert.equal(claim(driver, primeraCorrida.seq, T0), true);
  markDone(driver, primeraCorrida.seq);

  // La 2 esta bloqueada: se devuelve la 3, nunca la 2.
  const segundaCorrida = nextRunnable(driver, S5);
  assert.equal(segundaCorrida.seq, tercera.seq);
  assert.notEqual(segundaCorrida.seq, segunda.seq);

  claim(driver, segundaCorrida.seq, S5);
  markDone(driver, segundaCorrida.seq);

  // Al quedar la dependencia en done, la 2 ya puede correr.
  assert.equal(nextRunnable(driver, S5).seq, segunda.seq);

  markDone(driver, segunda.seq);
  assert.equal(nextRunnable(driver, S5), null);
  assert.equal(pendingCount(driver), 0);
});

// A6: el mismo seq no se reclama dos veces; la segunda devuelve false.
test("claim dos veces sobre el mismo seq da true y despues false (A6)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-claim");
  const item = enqueue(driver, venta("ORD-0001"));

  assert.equal(claim(driver, item.seq, T0), true);
  assert.equal(claim(driver, item.seq, T0), false);

  // Una fila en syncing no la devuelve nextRunnable mientras este en vuelo.
  assert.equal(nextRunnable(driver, T0), null);

  // Y una fila ya hecha tampoco se reclama.
  markDone(driver, item.seq);
  assert.equal(claim(driver, item.seq, T0), false);
});

// Backoff: cada fallo empuja el siguiente intento, y antes de esa hora la fila no
// se devuelve.
test("markFailed programa el reintento y nextRunnable lo respeta (backoff)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-backoff");
  const item = enqueue(driver, venta("ORD-0001"));

  claim(driver, item.seq, T0);
  markFailed(driver, item.seq, "timeout del backend", T0);

  // Antes del reintento programado no hay nada que correr.
  assert.equal(nextRunnable(driver, T0), null);
  // Dentro del tope del backoff ya esta listo de nuevo.
  assert.equal(nextRunnable(driver, "2026-01-01T10:05:00.000Z").seq, item.seq);
  assert.equal(pendingCount(driver), 1);
});

// Backoff: el reintento crece con cada intento. Se observa por el borde: si el
// segundo intento programara el mismo retraso que el primero, a esa hora la fila
// ya estaria lista.
test("el backoff crece con cada intento (backoff)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-backoff-crece");
  const item = enqueue(driver, venta("ORD-0001"));

  claim(driver, item.seq, T0);
  markFailed(driver, item.seq, "error 1", T0);

  const primerReintento = "2026-01-01T10:05:00.000Z";
  assert.equal(nextRunnable(driver, primerReintento).seq, item.seq);

  claim(driver, item.seq, primerReintento);
  markFailed(driver, item.seq, "error 2", primerReintento);

  // El primer retraso (1000 ms de base) ya se cumpliria a los 1,5 s del segundo
  // fallo; el segundo (2000 ms de base) todavia no.
  assert.equal(nextRunnable(driver, "2026-01-01T10:05:01.500Z"), null);
  assert.equal(nextRunnable(driver, "2026-01-01T10:05:02.000Z").seq, item.seq);
});

// Backoff: el retraso esta acotado por el tope documentado, no crece sin fin.
test("backoffDelayMs respeta el tope de 5 minutos (backoff)", async (t) => {
  for (let intentos = 1; intentos <= 60; intentos += 1) {
    const retraso = backoffDelayMs(intentos);
    assert.ok(Number.isInteger(retraso), `retraso entero, llego ${retraso}`);
    assert.ok(retraso > 0, `retraso positivo, llego ${retraso}`);
    assert.ok(retraso <= TOPE_BACKOFF_MS, `retraso ${retraso} mayor que el tope ${TOPE_BACKOFF_MS}`);
  }

  // Y el tope se alcanza de verdad (el backoff no se queda corto).
  assert.ok(
    backoffDelayMs(60) >= TOPE_BACKOFF_MS * 0.8,
    "en el intento 60 el retraso ya vive en la meseta del tope",
  );

  // Los primeros intentos son rapidos: no se arranca en el tope.
  assert.ok(backoffDelayMs(1) < backoffDelayMs(2));
  assert.ok(backoffDelayMs(2) < backoffDelayMs(3));
});

// B3/B4/B6: una fila que quedo en `syncing` por un corte vuelve a `pending`.
test("rearmStale devuelve a pending las filas que quedaron en syncing (B3, B4, B6)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-rearme");

  const primera = enqueue(driver, venta("ORD-0001"));
  const segunda = enqueue(driver, venta("ORD-0002"));
  const tercera = enqueue(driver, venta("ORD-0003"));

  claim(driver, primera.seq, T0);
  claim(driver, segunda.seq, T0);
  markDone(driver, tercera.seq);

  // Dos filas quedaron colgadas a mitad de envio (corte de luz / kill / reinicio).
  assert.equal(rearmStale(driver, UNA_HORA), 2);

  // Volvieron a pending: se puede reclamar de nuevo, en orden FIFO.
  const trasRearme = nextRunnable(driver, UNA_HORA);
  assert.equal(trasRearme.seq, primera.seq);

  // Una segunda pasada no encuentra nada colgado (nadie volvio a reclamar).
  assert.equal(rearmStale(driver, UNA_HORA), 0);

  assert.equal(claim(driver, primera.seq, UNA_HORA), true);

  // La fila ya sincronizada no se toca.
  const hecha = driver.get("SELECT state FROM outbox WHERE seq = ?", [tercera.seq]);
  assert.equal(hecha.state, "done");
});

// C1/C2: un conflicto sale de la cola automatica (lo resuelve un humano) pero
// sigue contando como pendiente del turno.
test("markConflict saca la fila de la cola automatica y la cuenta como pendiente (C1, C2)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-conflicto");

  const enConflicto = enqueue(driver, venta("ORD-0001"));
  enqueue(driver, venta("ORD-0002"));

  claim(driver, enConflicto.seq, T0);
  markConflict(driver, enConflicto.seq, "producto desactivado en el servidor");

  assert.equal(nextRunnable(driver, UNA_HORA).entityId, "ORD-0002");
  assert.equal(pendingCount(driver), 2);

  const fila = driver.get("SELECT state, last_error FROM outbox WHERE seq = ?", [enConflicto.seq]);
  assert.equal(fila.state, "conflict");
  assert.match(fila.last_error, /desactivado/);
});

// S16: Completar rearma la fila en conflicto de ESA entidad. Vuelve a pending,
// con los intentos en cero y sin espera, para que el ciclo la tome ya mismo.
test("rearmConflict devuelve a pending la fila en conflicto de la entidad (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-rearm-conflict");

  const objetivo = enqueue(driver, venta("ORD-0001"));
  const otra = enqueue(driver, venta("ORD-0002"));

  claim(driver, objetivo.seq, T0);
  markFailed(driver, objetivo.seq, "timeout", T0);
  claim(driver, objetivo.seq, UNA_HORA);
  markConflict(driver, objetivo.seq, "producto desactivado");
  claim(driver, otra.seq, T0);
  markConflict(driver, otra.seq, "otro conflicto");

  rearmConflict(driver, "ORD-0001", UNA_HORA);

  const fila = driver.get(
    `SELECT state, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError
       FROM outbox WHERE seq = ?`,
    [objetivo.seq],
  );
  assert.equal(fila.state, "pending");
  assert.equal(fila.attempts, 0);
  assert.equal(fila.nextAttemptAt, null);
  assert.equal(fila.lastError, "producto desactivado");

  // La otra entidad sigue en conflicto y la fila ya se puede reclamar.
  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [otra.seq]).state, "conflict");
  assert.equal(nextRunnable(driver, UNA_HORA).entityId, "ORD-0001");
});

// S16: nunca se rearma una fila que ya termino ni una que no existe, y un
// intento fallido no deja nada cambiado.
test("rearmConflict falla si la entidad no existe o no esta en conflict (S16)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-rearm-conflict-rechazos");
  const hecha = enqueue(driver, venta("ORD-0001"));
  const pendiente = enqueue(driver, venta("ORD-0002"));

  markDone(driver, hecha.seq);

  assert.throws(() => rearmConflict(driver, "ORD-0001", UNA_HORA), /no est.*conflict/i);
  assert.throws(() => rearmConflict(driver, "ORD-0002", UNA_HORA), /no est.*conflict/i);
  assert.throws(() => rearmConflict(driver, "ORD-9999", UNA_HORA), /no existe/i);

  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [hecha.seq]).state, "done");
  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [pendiente.seq]).state, "pending");
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 2);
});

// D5: la reserva de la devolucion nace en `blocked` (no la puede empujar un ciclo
// de sincronizacion) y solo pasa a `pending` cuando el backend acepta la nota de
// credito.
test("una fila encolada en blocked no se envia hasta que releaseBlocked la suelta (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-blocked-release");
  const reserva = enqueue(
    driver,
    venta("devolucion:ORD-0001", { kind: "transaccion", idempotencyKey: "devolucion:ORD-0001", state: "blocked" }),
  );

  assert.equal(reserva.state, "blocked");
  assert.equal(nextRunnable(driver, T0), null, "blocked no es candidata");
  assert.equal(claim(driver, reserva.seq, T0), false, "blocked no se puede reclamar");
  assert.equal(pendingCount(driver), 1, "sigue contando como pendiente del turno");

  releaseBlocked(driver, reserva.seq);

  const fila = driver.get(
    "SELECT state, next_attempt_at AS nextAttemptAt FROM outbox WHERE seq = ?",
    [reserva.seq],
  );
  assert.equal(fila.state, "pending");
  assert.equal(fila.nextAttemptAt, null);
  assert.equal(nextRunnable(driver, T0).seq, reserva.seq);
  assert.equal(claim(driver, reserva.seq, T0), true);
});

test("releaseBlocked rechaza una fila que no existe o que no esta en blocked (D5)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-release-blocked-rechazos");
  const pendiente = enqueue(driver, venta("ORD-0001"));

  assert.throws(() => releaseBlocked(driver, pendiente.seq), /no est.*blocked/i);
  assert.throws(() => releaseBlocked(driver, 9999), /no existe/i);

  assert.equal(driver.get("SELECT state FROM outbox WHERE seq = ?", [pendiente.seq]).state, "pending");
  assert.equal(driver.get("SELECT count(*) AS total FROM outbox").total, 1);
});

// S1/A8: un 429/503 con retryAfterMs lo propaga el motor al outbox.
test("markFailed respeta el retryAfterMs pedido por el servidor (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-retry-after");
  const item = enqueue(driver, venta("ORD-0001"));
  assert.equal(claim(driver, item.seq, T0), true);

  markFailed(driver, item.seq, "servidor: HTTP 429", T0, 30_000);

  const row = driver.get("SELECT next_attempt_at AS next FROM outbox WHERE seq = ?", [item.seq]);
  assert.equal(row.next, new Date(Date.parse(T0) + 30_000).toISOString());
});

// S1: si una dependencia desaparecio (p.ej. reserva de devolucion liberada), la
// fila dependiente no queda trabada para siempre.
test("una dependencia borrada no bloquea la fila dependiente (S1)", async (t) => {
  const driver = await openBaseDePrueba(t, "outbox-dependencia-borrada");
  const primera = enqueue(driver, venta("ORD-0001"));
  const segunda = enqueue(driver, venta("ORD-0002", { dependsOn: primera.seq }));
  driver.run("DELETE FROM outbox WHERE seq = ?", [primera.seq]);

  const siguiente = nextRunnable(driver, T0);
  assert.equal(siguiente.seq, segunda.seq);
});

