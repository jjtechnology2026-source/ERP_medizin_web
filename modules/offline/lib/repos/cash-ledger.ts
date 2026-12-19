// Libro de caja del turno: la base del arqueo offline (S6 / casos C3, C7, D1, D2
// de `odd/tasks/pos-offline-desktop.md`).
//
// §11: `cash_movement_local` acumula TODO el turno (ventas, devoluciones, gastos,
// apertura, anulaciones) con `metodo`, `moneda`, `monto_original`, `monto_ves` y
// `tasa`. Con eso el arqueo se puede calcular en cualquier momento sin red.
//
// REGLAS DE ORO
// - Idempotencia: el id del movimiento se deriva de (orden|turno, tipo, metodo,
//   moneda). Reintentar el mismo cobro devuelve el movimiento guardado y NO crea
//   otro: es lo que evita que un doble clic infle la caja (D12).
// - Nada se borra: una anulacion es un contramovimiento con monto negativo. Por
//   eso `expectedTotals` suma todas las filas y no necesita filtrar estados.
// - DINERO en INTEGER de unidades menores; la tasa es TEXT decimal exacto.

import type { SqlDriver } from "../db/driver.ts";

export interface CashMovementInput {
  sesionCajaId: string;
  /** Orden que origina el movimiento. Sin orden, el dueno es el turno. */
  orderId?: string | null;
  /** `apertura`, `venta`, `devolucion`, `anulacion`, `gasto`, `traspaso`, `ajuste`. */
  tipo: string;
  /** `efectivo`, `pago_movil`, `punto_venta`, `transferencia`, ... */
  metodo: string;
  moneda: string;
  montoOriginal: number;
  montoVes: number;
  tasa: string;
  deviceTime?: string;
  /** Id explicito, para reimportar un libro ya emitido. */
  id?: string;
}

export interface CashMovement {
  id: string;
  sesionCajaId: string;
  orderId: string | null;
  tipo: string;
  metodo: string;
  moneda: string;
  montoOriginal: number;
  montoVes: number;
  tasa: string;
  deviceTime: string;
  syncedAt: string | null;
}

export interface CashTotalLine {
  metodo: string;
  moneda: string;
  count: number;
  montoOriginal: number;
  montoVes: number;
}

export interface CashMonedaTotal {
  moneda: string;
  count: number;
  montoOriginal: number;
  montoVes: number;
}

export interface ExpectedTotals {
  sesionCajaId: string;
  /** Una linea por (metodo, moneda), ordenadas por metodo y moneda. */
  lines: CashTotalLine[];
  /** Agregado por moneda, ordenado por moneda. */
  byMoneda: CashMonedaTotal[];
  /** Total en VES: lo que se compara contra el conteo fisico en bolivares. */
  totalVes: number;
}

const SELECT_COLUMNS = `
  id,
  sesion_caja_id AS sesionCajaId,
  order_id AS orderId,
  tipo,
  metodo,
  moneda,
  monto_original AS montoOriginal,
  monto_ves AS montoVes,
  tasa,
  device_time AS deviceTime,
  synced_at AS syncedAt
`;

/**
 * Agrega un movimiento al libro del turno.
 *
 * Es idempotente por (orden|turno, tipo, metodo, moneda): si el movimiento ya
 * existe, devuelve el guardado sin sumar nada. Un cobro mixto con dos pagos del
 * mismo metodo y moneda tiene que venir ya agregado por quien arma la venta; la
 * ruta compuesta (`createLocalOrder`) lo hace sola.
 */
export function addCashMovement(driver: SqlDriver, input: CashMovementInput): CashMovement {
  assertTexto(input.sesionCajaId, "sesionCajaId");
  assertTexto(input.tipo, "tipo");
  assertTexto(input.metodo, "metodo");
  assertTexto(input.moneda, "moneda");
  assertTexto(input.tasa, "tasa");
  assertEntero(input.montoOriginal, "montoOriginal");
  assertEntero(input.montoVes, "montoVes");

  const orderId = input.orderId ?? null;
  const id = input.id ?? movementId(orderId ?? input.sesionCajaId, input.tipo, input.metodo, input.moneda);

  return driver.transaction(() => {
    driver.run(
      `INSERT INTO cash_movement_local (id, sesion_caja_id, order_id, tipo, metodo, moneda,
         monto_original, monto_ves, tasa, device_time, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO NOTHING`,
      [
        id,
        input.sesionCajaId,
        orderId,
        input.tipo,
        input.metodo,
        input.moneda,
        input.montoOriginal,
        input.montoVes,
        input.tasa,
        input.deviceTime ?? new Date().toISOString(),
      ],
    );

    const stored = driver.get<CashMovement>(`SELECT ${SELECT_COLUMNS} FROM cash_movement_local WHERE id = ?`, [
      id,
    ]);

    if (stored === undefined) {
      throw new Error(`el movimiento de caja ${id} no se guardo`);
    }

    return stored;
  });
}

/**
 * Esperado del turno por metodo y por moneda.
 *
 * Regla exacta (y probada): suma TODAS las filas del turno, con `synced_at` nulo o
 * no. Un movimiento sin sincronizar es el caso normal offline y justamente lo que
 * el arqueo tiene que contar: si se excluyera, el esperado mentiria hacia abajo.
 * No se filtra por `tipo` porque una anulacion ya entra negativa. Lo unico que se
 * excluye es lo que pertenece a otro turno.
 */
export function expectedTotals(driver: SqlDriver, sesionCajaId: string): ExpectedTotals {
  const lines = driver.all<CashTotalLine>(
    `SELECT metodo,
            moneda,
            count(*) AS count,
            coalesce(sum(monto_original), 0) AS montoOriginal,
            coalesce(sum(monto_ves), 0) AS montoVes
       FROM cash_movement_local
      WHERE sesion_caja_id = ?
      GROUP BY metodo, moneda
      ORDER BY metodo ASC, moneda ASC`,
    [sesionCajaId],
  );

  const byMoneda = driver.all<CashMonedaTotal>(
    `SELECT moneda,
            count(*) AS count,
            coalesce(sum(monto_original), 0) AS montoOriginal,
            coalesce(sum(monto_ves), 0) AS montoVes
       FROM cash_movement_local
      WHERE sesion_caja_id = ?
      GROUP BY moneda
      ORDER BY moneda ASC`,
    [sesionCajaId],
  );

  const totalVes = byMoneda.reduce((total, linea) => total + linea.montoVes, 0);

  return { sesionCajaId, lines, byMoneda, totalVes };
}

export interface ArqueoInput {
  sesionCajaId: string;
  /**
   * Conteo fisico tal como lo arma el POS: el mismo `ConteoFisicoDto` del backend
   * (totales por metodo/moneda, observacion). Se guarda como JSON opaco.
   */
  conteoFisico: unknown;
  /** `contado - esperado`, por metodo/moneda. Opaco por la misma razon. */
  diferencia?: unknown;
  now?: string;
}

export interface Arqueo {
  sesionCajaId: string;
  conteoFisico: unknown;
  diferencia: unknown;
  createdAt: string;
  syncedAt: string | null;
}

/**
 * Guarda el arqueo local del turno (uno por sesion: la PK es `sesion_caja_id`).
 *
 * El conteo se guarda tal cual, incluida la diferencia: si el arqueo no cuadra, se
 * sincroniza igual con su observacion (C3). Recalcular o "corregir" el conteo
 * fisico en local es falsear el arqueo.
 */
export function saveArqueo(driver: SqlDriver, input: ArqueoInput): Arqueo {
  assertTexto(input.sesionCajaId, "sesionCajaId");

  const createdAt = canonical(input.now ?? new Date().toISOString());

  driver.run(
    `INSERT INTO arqueo_local (sesion_caja_id, conteo_fisico_json, diferencia_json, created_at, synced_at)
     VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(sesion_caja_id) DO UPDATE SET
       conteo_fisico_json = excluded.conteo_fisico_json,
       diferencia_json = excluded.diferencia_json,
       created_at = excluded.created_at`,
    [
      input.sesionCajaId,
      JSON.stringify(input.conteoFisico ?? null),
      input.diferencia === undefined || input.diferencia === null
        ? null
        : JSON.stringify(input.diferencia),
      createdAt,
    ],
  );

  const stored = loadArqueo(driver, input.sesionCajaId);

  if (stored === null) {
    throw new Error(`el arqueo de ${input.sesionCajaId} no se guardo`);
  }

  return stored;
}

/** Arqueo guardado del turno, o `null` si todavia no se hizo. */
export function loadArqueo(driver: SqlDriver, sesionCajaId: string): Arqueo | null {
  const row = driver.get<{
    sesionCajaId: string;
    conteoFisicoJson: string;
    diferenciaJson: string | null;
    createdAt: string;
    syncedAt: string | null;
  }>(
    `SELECT sesion_caja_id AS sesionCajaId,
            conteo_fisico_json AS conteoFisicoJson,
            diferencia_json AS diferenciaJson,
            created_at AS createdAt,
            synced_at AS syncedAt
       FROM arqueo_local WHERE sesion_caja_id = ?`,
    [sesionCajaId],
  );

  if (row === undefined) {
    return null;
  }

  return {
    sesionCajaId: row.sesionCajaId,
    conteoFisico: parseJson(row.conteoFisicoJson),
    diferencia: row.diferenciaJson === null ? null : parseJson(row.diferenciaJson),
    createdAt: row.createdAt,
    syncedAt: row.syncedAt,
  };
}

function movementId(owner: string, tipo: string, metodo: string, moneda: string): string {
  return `cm:${owner}:${tipo}:${metodo}:${moneda}`;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertTexto(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`cash-ledger necesita ${label} no vacio, llego ${JSON.stringify(value)}`);
  }
}

function assertEntero(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} tiene que ser un entero en unidades menores, llego ${value}`);
  }
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida en el arqueo: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
