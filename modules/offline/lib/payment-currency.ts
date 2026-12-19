// S1/D1: moneda del pago segun el metodo que emite el POS.
//
// El POS manda los pagos en divisa como method "dollars" o "divisaElectronica"
// sin el campo `currency` (ver current-order.store.ts). Si el sidecar los
// tomara por VES, el libro de caja y el arqueo quedarian cortos por la tasa.

function normalizarMetodo(metodo: string): string {
  return metodo
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function texto(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const limpio = valor.trim();
  return limpio === "" ? null : limpio;
}

/** Metodos que el POS cobra en dolares aunque no traigan `currency`. */
export function esMetodoEnDivisa(metodo: string): boolean {
  const normalizado = normalizarMetodo(metodo);
  return (
    normalizado === "dollars" ||
    normalizado === "dollar" ||
    normalizado === "usd" ||
    normalizado === "divisaelectronica" ||
    normalizado === "divisa_electronica"
  );
}

/**
 * Moneda efectiva del pago: manda la explicita (`currency`/`moneda`); si no
 * viene y el metodo es de divisa, es USD; si no, VES.
 */
export function monedaDePago(
  metodo: string,
  currency: unknown,
  moneda: unknown,
): string {
  const explicita = texto(currency) ?? texto(moneda);
  if (explicita !== null) return explicita;
  return esMetodoEnDivisa(metodo) ? "USD" : "VES";
}
