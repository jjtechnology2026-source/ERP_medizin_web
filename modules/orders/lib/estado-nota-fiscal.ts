// Estado de una nota de crédito/débito, para que el diálogo no confunda un
// documento no fiscal con un fallo de emisión.
//
// Con los modos `simple` y POS 80 la nota no la emite la máquina: la numera el
// sistema (`NOFISCAL-NC-<n>`, sin comprobante fiscal) y el backend lo declara con
// `fiscal_success: false`. Ese documento está bien emitido. El que falló es el que
// trae `fiscal_error` o un control de la familia de fallo (`FALLO-`), y ésos son
// los únicos que pueden pintarse en rojo como error.

import type { FiscalNoteDetail } from "@/modules/cash-register/types/fiscal-notes.types";

/**
 * Familias de control que numera el SISTEMA para un documento no fiscal.
 *
 * `FAC-` y `FALLO-` no están: son marcas de emisión fallida (el comprobante no
 * salió), no documentos que el sistema haya decidido emitir así.
 */
const FAMILIAS_DEL_SISTEMA = ["NOFISCAL-", "SIMPLE-", "POS80-"] as const;

/**
 * - `fiscal`: la máquina emitió el comprobante (`fiscal_success: true`).
 * - `sistema`: documento no fiscal, numerado por el sistema. Correcto, no es error.
 * - `error`: no hay comprobante y sí un fallo, declarado o implícito.
 */
export type EstadoNotaFiscal = "fiscal" | "sistema" | "error";

export function estadoNotaFiscal(
  note: Pick<FiscalNoteDetail, "fiscal_success" | "fiscal_error" | "numero_control">,
): EstadoNotaFiscal {
  if (note.fiscal_success === true) return "fiscal";

  // Un error declarado gana sobre la forma del número: si el canal avisó que falló,
  // el documento no salió, por más que el control parezca del sistema.
  if ((note.fiscal_error ?? "").trim() !== "") return "error";

  const control = (note.numero_control ?? "").trim().toUpperCase();
  const delSistema = FAMILIAS_DEL_SISTEMA.some((familia) =>
    control.startsWith(familia),
  );

  // Sin familia reconocible y sin `fiscal_success`, la nota no dice qué le pasó:
  // se mantiene el estado de error de siempre en vez de afirmar que salió bien.
  return delSistema ? "sistema" : "error";
}
