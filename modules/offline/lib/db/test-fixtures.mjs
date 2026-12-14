// Datos de prueba compartidos por las pruebas de la base local. No es un archivo
// de prueba (no acaba en `.test.mjs`): solo arma las filas para no repetir el
// orden de columnas en cada caso.

export const INSERT_ORDER =
  "INSERT INTO order_local (id, sesion_caja_id, agent_id, total, currency, rate, device_time, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

export const INSERT_ORDER_ITEM =
  "INSERT INTO order_item_local (order_id, product_id, lote, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)";

/** `total` en unidades menores (centimos): 12,34 VES. */
export function orderParams(id) {
  return [
    id,
    "ses-1",
    "agente-1",
    1234,
    "VES",
    "36.5000",
    "2026-01-01T10:00:00.000Z",
    "pending",
    "{}",
    "2026-01-01T10:00:00.000Z",
  ];
}
