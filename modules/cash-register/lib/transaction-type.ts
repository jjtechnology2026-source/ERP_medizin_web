/**
 * Tipo de un movimiento de caja tal como llega del backend.
 *
 * Vive en `lib/` y no en el servicio porque es una regla de negocio con dos
 * filos: una `Venta` entra al cuadre, una `Devolucion` resta, y desde S43 un
 * **`Retiro`** (el depósito al banco) es plata que sale del cajón, igual que un
 * `Gasto`. Antes del retiro, cualquier tipo no reconocido caía en `unknown` y
 * desaparecía del cuadre: el cajero veía un esperado que incluía la plata que ya
 * había mandado al banco.
 *
 * El backend puede mandar el tipo como texto (`"Retiro"`) o como variante de
 * enum serializada (`{ Retiro: null }`), así que se toleran las dos formas.
 */

export type TransactionTypeValue =
  | "sale"
  | "expense"
  | "refund"
  | "withdrawal"
  | "unknown";

/** `true` cuando el tipo es plata que sale del cajón sin ser venta. */
export function esSalidaDeEfectivo(tipo: TransactionTypeValue): boolean {
  return tipo === "expense" || tipo === "withdrawal";
}

export function parseTransactionType(tipo: unknown): TransactionTypeValue {
  let crudo = "";
  if (typeof tipo === "string") {
    crudo = tipo;
  } else if (tipo && typeof tipo === "object") {
    const claves = Object.keys(tipo as Record<string, unknown>);
    crudo = claves[0] ?? "";
  }
  const valor = crudo.trim().toLowerCase();

  if (valor === "venta" || valor === "sale") return "sale";
  if (valor === "gasto" || valor === "expense") return "expense";
  if (valor === "devolucion" || valor === "devolución" || valor === "refund") {
    return "refund";
  }
  // S43: el depósito al banco. `RetiroCaja` es el nombre que usa la caja chica
  // para el mismo movimiento de plata que sale.
  if (
    valor === "retiro" ||
    valor === "retirocaja" ||
    valor === "withdrawal"
  ) {
    return "withdrawal";
  }
  return "unknown";
}
