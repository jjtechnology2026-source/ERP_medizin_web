import type { ZReportOperation } from "@/modules/cash-register/lib/z-report-day-guard";

/**
 * Salida "registrar solo el libro de ventas" de los modales del cierre fiscal.
 *
 * El cierre se dispara desde UN solo boton que imprime, y ese boton entra a dos
 * modales distintos segun el dia: la confirmacion simple cuando no hay nada, y
 * el aviso cuando ya hay un Z o no se pudo verificar. Cual de los dos se abre lo
 * decide la guardia con su `status`; lo que decide esta funcion es si adentro se
 * ofrece la salida de reparacion.
 *
 * Tiene que ofrecerse en LOS DOS modales, no solo en la confirmacion simple:
 * cuando el dia ya tiene un Z, o cuando el listado no respondio, cargar solo el
 * libro es justamente la operacion que evita un segundo papel. Ofrecerla
 * unicamente con el dia limpio la dejaba inalcanzable en los casos para los que
 * existe, y el aviso mandaba a imprimir un segundo Z.
 *
 * Vive aca, fuera del JSX, a proposito: es una decision de producto y el repo no
 * tiene runner de componentes, asi que aca se puede probar de verdad. Si cada
 * modal decidiera lo suyo, la regla se desincronizaria como ya paso.
 */
export const Z_REPAIR_EXIT_LABEL =
  "El papel del Z ya salió: registrar solo en el libro de ventas";

export interface ZRepairExit {
  label: string;
  /** El camino de reingreso que ya existe; esta funcion no fabrica uno. */
  onChooseRegister: () => void;
}

/**
 * Devuelve la salida lista para pintar, o `null` cuando no corresponde.
 *
 * `null` en dos casos:
 * - se entro por "registrar": ofrecer registrar no aporta nada;
 * - el padre no dio el enganche de reingreso: un boton sin accion es peor que
 *   ninguno, y el enganche es el que rehace la guardia con `register`.
 */
export function zRepairExit(
  mode: ZReportOperation,
  onChooseRegister?: () => void,
): ZRepairExit | null {
  if (!onChooseRegister) return null;
  if (mode !== "print") return null;
  return { label: Z_REPAIR_EXIT_LABEL, onChooseRegister };
}
