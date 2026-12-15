// Identidad local de la terminal del POS offline (S27 / caso H2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El lease firmado viene atado a `terminal_id` y `pharmacy_id`. Para que una base
// copiada con el lease de otra maquina no verifique, la terminal guarda SU
// identidad local en la tabla `terminal`:
// - `id`: el identificador que el POS mando al backend al abrir turno (D8:
//   `terminalId` explicito, o `MARA_POS_TERMINAL_ID`, o el nombre del equipo).
// - `hostname`: el nombre de la maquina que registro la terminal. Si la base
//   viaja a otra PC, el nombre no coincide y el lease no verifica.
// - `pharmacy_id`: la farmacia a la que pertenece esta terminal.
//
// La fila se escribe al emitir el lease (`issueLease`), que es la unica
// operacion que crea autoridad para vender sin red.

import { hostname } from "node:os";

import type { SqlDriver } from "../db/driver.ts";

/** Variable de entorno con el id de terminal configurado en el equipo. */
export const LOCAL_TERMINAL_ID_ENV = "MARA_POS_TERMINAL_ID";

export interface LocalTerminal {
  id: string;
  pharmacyId: string;
  groupId: string;
  cajaId: string;
  fiscalSerie: string | null;
  /** Nombre de la maquina que registro la terminal (H2). */
  hostname: string;
  createdAt: string;
}

const SELECT_COLUMNS = `
  id,
  pharmacy_id AS pharmacyId,
  group_id AS groupId,
  caja_id AS cajaId,
  fiscal_serie AS serieFiscal,
  hostname,
  created_at AS createdAt
`;

/** Nombre de la maquina actual: el ancla fisica contra la que se compara. */
export function currentMachineName(): string {
  return hostname();
}

/**
 * Identificador local de la terminal (D8): el explicito si vino, si no la
 * variable de entorno del equipo, si no el nombre de la maquina.
 */
export function resolveLocalTerminalId(explicit?: string): string {
  const candidato = typeof explicit === "string" ? explicit.trim() : "";

  if (candidato !== "") {
    return candidato;
  }

  const delEntorno = (process.env[LOCAL_TERMINAL_ID_ENV] ?? "").trim();

  if (delEntorno !== "") {
    return delEntorno;
  }

  return hostname();
}

/**
 * Guarda la identidad local de la terminal. La terminal atiende una caja a la
 * vez, asi que la tabla mantiene una sola fila: la ultima apertura reemplaza a
 * la anterior dentro de la misma transaccion.
 */
export function saveLocalTerminal(driver: SqlDriver, terminal: LocalTerminal): void {
  if (typeof terminal?.id !== "string" || terminal.id.trim() === "") {
    throw new Error("saveLocalTerminal necesita el id de la terminal");
  }

  if (typeof terminal.pharmacyId !== "string" || terminal.pharmacyId.trim() === "") {
    throw new Error("saveLocalTerminal necesita la farmacia de la terminal");
  }

  driver.transaction(() => {
    driver.run("DELETE FROM terminal WHERE id <> ?", [terminal.id]);
    driver.run(
      `INSERT INTO terminal (id, pharmacy_id, group_id, caja_id, fiscal_serie, hostname, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         pharmacy_id = excluded.pharmacy_id,
         group_id = excluded.group_id,
         caja_id = excluded.caja_id,
         fiscal_serie = excluded.fiscal_serie,
         hostname = excluded.hostname,
         created_at = excluded.created_at`,
      [
        terminal.id,
        terminal.pharmacyId,
        terminal.groupId ?? "",
        terminal.cajaId ?? "",
        terminal.fiscalSerie ?? null,
        terminal.hostname ?? "",
        terminal.createdAt,
      ],
    );
  });
}

/** Identidad local registrada, o `null` si todavia no se abrio un turno. */
export function loadLocalTerminal(driver: SqlDriver): LocalTerminal | null {
  const row = driver.get<LocalTerminal>(
    `SELECT ${SELECT_COLUMNS} FROM terminal ORDER BY created_at DESC, id DESC LIMIT 1`,
  );

  return row === undefined ? null : row;
}
