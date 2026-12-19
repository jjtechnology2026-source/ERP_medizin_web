// Utilidades de las pruebas del motor de sincronizacion (T7). No acaba en
// `.test.mjs`, asi que el runner no lo trata como prueba.
//
// El transporte es FALSO y graba cada llamada: el motor no habla con la red, asi
// que la prueba puede decidir exactamente que responde el backend en cada fase
// (push/confirm) sin levantar un servidor ni simular tiempos.

import { enqueue } from "../outbox/engine.ts";
import { openBaseDePrueba } from "../repos/testing.mjs";

export { openBaseDePrueba };

const T0 = "2026-01-01T10:00:00.000Z";

/** Encola una venta local como la encolaria la ruta offline (T8). */
export function encolarVenta(driver, id, overrides = {}) {
  return enqueue(driver, {
    kind: "order.created",
    entityId: id,
    payload: { id },
    idempotencyKey: id,
    now: T0,
    ...overrides,
  });
}

/** Estado guardado de una fila del outbox, sin exponer columnas internas de mas. */
export function filaOutbox(driver, seq) {
  return driver.get(
    `SELECT seq, state, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError
       FROM outbox WHERE seq = ?`,
    [seq],
  );
}

/**
 * Transporte falso con plan por fase.
 *
 * `plan.push(item, n)` y `plan.confirm(item, push, n)` reciben la fila y el numero
 * de llamada (1 = primera) y devuelven el resultado. Sin plan, todo sale bien:
 * push 200 y confirm `applied`.
 *
 * Si el plan lanza, el motor ve una promesa rechazada, que es exactamente el caso
 * "el transporte explota" que tiene que quedar reportado en el resumen.
 */
export function transporteFalso(plan = {}) {
  const pushes = [];
  const confirms = [];

  const transport = {
    async push(item) {
      pushes.push(item);

      if (plan.push === undefined) {
        return { ok: true, status: 200, response: { id: item.entityId, saleStatus: "Applied" } };
      }

      return await plan.push(item, pushes.length);
    },

    async confirm(item, push) {
      confirms.push({ item, push });

      if (plan.confirm === undefined) {
        return { status: "applied" };
      }

      return await plan.confirm(item, push, confirms.length);
    },
  };

  return { transport, pushes, confirms };
}
