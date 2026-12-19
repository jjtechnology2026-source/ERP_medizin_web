import type { SearchOrdersTotals } from "@/modules/orders/hooks/useOrders";

/**
 * Clave del selector de mes que significa "todo el alcance" (la opción por
 * defecto del panel).
 */
export const PANEL_SCOPE_MONTH = "all";

export type PanelScopeNumbers = {
  totalOrders: number;
  totalSales: number;
};

/**
 * Las dos tarjetas de alcance del panel ("Total de Ordenes" y "Total de Ventas")
 * leídas del envelope del servidor en vez de sumar la página.
 *
 * `GET /admin/Orders/SearchOrders` calcula `totals` sobre el conjunto filtrado
 * COMPLETO, no sobre la página (`search_orders_scope_sql` omite el cursor a
 * propósito), así que estas dos cifras valen para todo el alcance aunque la
 * pantalla sólo pida las primeras filas.
 *
 * - `orders` es el `count()` del alcance: el mismo `Set(order.id).size` que
 *   sumaba el cliente, sin el tope de la página.
 * - `sales_gross` es `sum(totalreal)` restringido a las ventas (`Completed` /
 *   `Paid`): exactamente la suma que hacía el cliente sobre las filas, que ya
 *   venían sin `Anulada`/`Cancelled` pero que además incluye los estados que no
 *   son venta (`Quoted`, `Pending`, `PipelineFailed`) y el tope de 500. Se usa
 *   el bruto y no `sales` (neto de notas de crédito) para no cambiar lo que la
 *   tarjeta mide: el neto es la cifra de la pantalla de estadísticas.
 *
 * **Con un mes elegido** la respuesta viene de una request acotada por rango
 * (`date.start` / `date.end`), así que `totals.orders` ya es el mes. Las ventas
 * del mes salen de `by_month[mes].sales` y no de `sales_gross`: la curva del
 * panel siempre midió el bruto de **todo** el alcance sin filtrar por estado, y
 * cambiar esa definición movería la cifra de la tarjeta sin que nadie lo pida.
 *
 * Devuelve `null` cuando el número del servidor no aplica o no se puede leer, y
 * el llamador cae al cálculo sobre las filas cargadas:
 * - un backend viejo no manda `totals` ni los agregados nuevos;
 * - un `totals` incompleto no se rellena con 0 (sería inventar una cifra).
 */
export function panelScopeNumbers(
  totals: SearchOrdersTotals | null | undefined,
  selectedMonthKey: string,
): PanelScopeNumbers | null {
  if (!totals) return null;

  if (selectedMonthKey === PANEL_SCOPE_MONTH) {
    if (typeof totals.orders !== "number" || typeof totals.sales_gross !== "number") return null;
    return { totalOrders: totals.orders, totalSales: totals.sales_gross };
  }

  const bucket = totals.by_month?.find((month) => month.month === selectedMonthKey);
  if (!bucket) return null;
  return { totalOrders: bucket.orders, totalSales: bucket.sales };
}
