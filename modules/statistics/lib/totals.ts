/**
 * "Total ventas (neto)" de la pantalla de estadísticas.
 *
 * Sale de `totals.sales` del envelope, que el backend calcula sobre el conjunto
 * filtrado completo y ya neto de notas de crédito
 * (`sales_gross - sales_returned`). La pantalla NO re-deriva ni re-escala esa
 * cifra: sólo la lee.
 *
 * Devuelve `null` cuando el backend no la manda (backend viejo) o cuando lo que
 * llegó no es un número, para que la tarjeta muestre "---" en vez de un 0 que
 * parecería una medición.
 */
export function netSalesFromTotals(
  totals: { sales?: unknown } | null | undefined,
): number | null {
  const sales = totals?.sales;
  return typeof sales === "number" ? sales : null;
}
