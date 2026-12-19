// D9: bloque de correlativos no fiscales (POS80) reservado al abrir turno.
//
// El bloque viaja firmado en el lease. Se consume localmente en orden estricto y
// nunca se inventa un número si se agota o no hay bloque.

import type { SqlDriver } from "../db/driver.ts";
import { getMeta, setMeta } from "./meta.ts";

export const FISCAL_RESERVA_META_KEY = "fiscal_reserva";
export const FISCAL_RESERVA_AGOTADA_CODE = "FISCAL_RESERVA_AGOTADA";
export const FISCAL_RESERVA_AUSENTE_CODE = "FISCAL_RESERVA_AUSENTE";

export interface FiscalReservation {
  sesionCajaId: string;
  serie: string;
  desde: number;
  hasta: number;
  siguiente: number;
}

export interface FiscalBlockInput {
  sesionCajaId: string;
  serie: string;
  desde: number;
  hasta: number;
}

export type ConsumeFiscalResult =
  | { ok: true; numeroControl: string; serie: string }
  | { ok: false; code: string; message: string };

function entero(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function saveFiscalReservation(driver: SqlDriver, input: FiscalBlockInput): FiscalReservation {
  const serie = String(input.serie ?? "").trim();
  const desde = entero(input.desde);
  const hasta = entero(input.hasta);
  const sesionCajaId = String(input.sesionCajaId ?? "").trim();
  if (serie === "" || desde === null || hasta === null || hasta < desde || sesionCajaId === "") {
    throw new Error("reserva fiscal invalida");
  }

  const previa = loadFiscalReservation(driver);
  const siguiente =
    previa !== null &&
    previa.sesionCajaId === sesionCajaId &&
    previa.serie === serie &&
    previa.desde === desde &&
    previa.hasta === hasta &&
    previa.siguiente >= desde &&
    previa.siguiente <= hasta + 1
      ? previa.siguiente
      : desde;
  const reserva: FiscalReservation = { sesionCajaId, serie, desde, hasta, siguiente };
  setMeta(driver, FISCAL_RESERVA_META_KEY, JSON.stringify(reserva));
  return reserva;
}

export function clearFiscalReservation(driver: SqlDriver): void {
  driver.run("DELETE FROM meta WHERE key = ?", [FISCAL_RESERVA_META_KEY]);
}

export function loadFiscalReservation(driver: SqlDriver): FiscalReservation | null {
  const raw = getMeta(driver, FISCAL_RESERVA_META_KEY);
  if (raw === null || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("meta.fiscal_reserva corrupto: " + JSON.stringify(raw));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("meta.fiscal_reserva corrupto: " + JSON.stringify(raw));
  }
  const registro = parsed as Record<string, unknown>;
  const sesionCajaId = typeof registro.sesionCajaId === "string" ? registro.sesionCajaId.trim() : "";
  const serie = typeof registro.serie === "string" ? registro.serie.trim() : "";
  const desde = entero(registro.desde);
  const hasta = entero(registro.hasta);
  const siguiente = entero(registro.siguiente);
  if (
    sesionCajaId === "" ||
    serie === "" ||
    desde === null ||
    hasta === null ||
    siguiente === null ||
    hasta < desde
  ) {
    throw new Error("meta.fiscal_reserva corrupto: " + JSON.stringify(raw));
  }
  return { sesionCajaId, serie, desde, hasta, siguiente };
}

/** Consume el siguiente correlativo del bloque, en orden y sin huecos. */
export function consumeFiscalControl(driver: SqlDriver): ConsumeFiscalResult {
  return driver.transaction(() => {
    const reserva = loadFiscalReservation(driver);
    if (reserva === null) {
      return {
        ok: false as const,
        code: FISCAL_RESERVA_AUSENTE_CODE,
        message: "No hay bloque de correlativos reservado para este turno: no se puede emitir el comprobante sin conexión.",
      };
    }
    if (reserva.siguiente > reserva.hasta) {
      return {
        ok: false as const,
        code: FISCAL_RESERVA_AGOTADA_CODE,
        message: "El bloque de correlativos del turno se agotó: no se puede emitir otro comprobante sin conexión. Cerrá y reabrí el turno con internet.",
      };
    }
    const numero = reserva.siguiente;
    setMeta(
      driver,
      FISCAL_RESERVA_META_KEY,
      JSON.stringify({ ...reserva, siguiente: numero + 1 }),
    );
    return { ok: true as const, numeroControl: reserva.serie + "-" + numero, serie: reserva.serie };
  });
}
