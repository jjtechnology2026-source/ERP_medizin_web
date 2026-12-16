// Reporte Z offline para los tres modos de facturacion (S15, S4 / caso C9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Modulo PURO: arma y valida el cuerpo que viaja al backend cuando se registra un
// Z capturado sin internet. No conoce la red ni la base local.
//
// Los nombres de los campos NO se inventan: son los mismos que manda el cliente
// online (`fiscal-z-report.service.ts` y `buildZRegisterPayload`):
// - captura-maquina: `fiscal_date`, `z_number_maquina`, `fiscal_serial`,
//   `sesion_caja_id`, `maquina`.
// - registro: `z_number`, `fiscal_date`, `fiscal_serial`, `maquina`,
//   `sesion_caja_id`, `origen`.
//
// En `maquina_fiscal` la lectura de la maquina es obligatoria (es lo que el
// backend persiste verbatim y con lo que compara contra el sistema). En `pos80` y
// `libro` no hay lectura de maquina y la captura no se envia.

export type ZModo = "maquina_fiscal" | "pos80" | "libro";

export interface ZPendingInput {
  modo: ZModo;
  farmaciaId: string;
  fecha: string;
  numeroZ: string | number | null;
  lecturaMaquina: Record<string, unknown> | null;
  totales: Record<string, unknown>;
  sesionCajaId: string;
  cajaId: string;
  agenteId: string;
  /** Serial de la maquina fiscal (maquina_fiscal); se preserva para el backend. */
  fiscalSerial?: string | null;
}

export interface ZPendingValidation {
  ok: boolean;
  missing?: string[];
}

/** El origen que entiende el backend para cada modo de facturacion. */
export function zOrigenFor(modo: ZModo): "maquina_fiscal" | "pos80" | "libro" {
  return modo;
}

/**
 * Verifica que el Z capture los datos minimos antes de encolarlo.
 *
 * `missing` nombra exactamente los campos ausentes con el nombre del contrato de
 * entrada (`fecha`, `numeroZ`, `lecturaMaquina`, `totales`), para que la UI y la
 * bandeja no tengan que adivinar que falta.
 *
 * En `libro` el `numeroZ` es opcional: es la secuencia del libro y el backend la
 * deriva del cierre anterior cuando no viene.
 */
export function validarZPending(input: ZPendingInput): { ok: true } | { ok: false; missing: string[] } {
  const missing: string[] = [];

  if (typeof input.fecha !== "string" || input.fecha.trim() === "") {
    missing.push("fecha");
  }

  if (input.modo !== "libro" && !numeroZValido(input.numeroZ)) {
    missing.push("numeroZ");
  }

  if (input.modo === "maquina_fiscal" && !recordNoVacio(input.lecturaMaquina)) {
    missing.push("lecturaMaquina");
  }

  if (!recordNoVacio(input.totales)) {
    missing.push("totales");
  }

  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

/**
 * Arma el cuerpo de la operacion `z.report` para el outbox.
 *
 * `capturaMaquina` se envia antes del registro solo en maquina fiscal; en los
 * otros dos origenes es `null`. `registro` reproduce las claves del alta online
 * para cada origen y nunca incluye `invoices` (el backend calcula el rango real).
 */
export function construirPayloadZ(input: ZPendingInput): {
  capturaMaquina: Record<string, unknown> | null;
  registro: Record<string, unknown>;
} {
  const origen = zOrigenFor(input.modo);
  const fecha = typeof input.fecha === "string" ? input.fecha.trim() : "";
  const sesion = typeof input.sesionCajaId === "string" ? input.sesionCajaId.trim() : "";
  const farmacia = typeof input.farmaciaId === "string" ? input.farmaciaId.trim() : "";
  const numero = numeroZNormalizado(input.numeroZ);
  const lectura = input.modo === "maquina_fiscal" && input.lecturaMaquina !== null
    ? { ...input.lecturaMaquina }
    : null;

  const registro: Record<string, unknown> = {};
  const serialMaquina =
    typeof input.fiscalSerial === "string" && input.fiscalSerial.trim() !== ""
      ? input.fiscalSerial.trim()
      : "";

  if (numero !== null) {
    registro.z_number = numero;
  }

  if (fecha !== "") {
    registro.fiscal_date = fecha;
  }

  // POS80: el serial sintetico es el mismo que arma el fallback online
  // (`farmacia-fecha-Nº Z`). La maquina fiscal usa el serial real si vino; si no,
  // el backend lo deriva de la captura/farmacia.
  if (input.modo === "pos80" && farmacia !== "" && fecha !== "" && numero !== null) {
    registro.fiscal_serial = `${farmacia}-${fecha}-${numero}`;
  } else if (input.modo === "maquina_fiscal" && serialMaquina !== "") {
    registro.fiscal_serial = serialMaquina;
  }

  if (lectura !== null) {
    registro.maquina = lectura;
  }

  if (sesion !== "") {
    registro.sesion_caja_id = sesion;
  }

  registro.origen = origen;

  let capturaMaquina: Record<string, unknown> | null = null;

  if (input.modo === "maquina_fiscal" && lectura !== null) {
    capturaMaquina = { fiscal_date: fecha };
    if (numero !== null) {
      capturaMaquina.z_number_maquina = numero;
    }
    if (serialMaquina !== "") {
      capturaMaquina.fiscal_serial = serialMaquina;
    }
    if (sesion !== "") {
      capturaMaquina.sesion_caja_id = sesion;
    }
    capturaMaquina.maquina = lectura;
  }

  return { capturaMaquina, registro };
}

function numeroZValido(value: string | number | null): boolean {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return false;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed > 0;
  }

  return false;
}

function numeroZNormalizado(value: string | number | null): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

function recordNoVacio(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}
