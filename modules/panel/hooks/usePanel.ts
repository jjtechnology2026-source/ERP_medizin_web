import { useEffect, useMemo, useState } from "react";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { useApiQuery } from "@/modules/core/hooks/useApi";
import { businessDayStartIso, localMonthStr } from "@/modules/core/utils/date";
import type { SearchOrdersTotals } from "@/modules/orders/hooks/useOrders";
import type { Order } from "@/modules/orders/types/orders";
import { PANEL_SCOPE_MONTH, panelScopeNumbers } from "../lib/scopeTotals";

export type SaleTypeCounts = {
  delivery: number;
  pickup: number;
  local: number;
};

/**
 * Filas que se piden de la página.
 *
 * Los números del panel salen de `totals`, que el servidor calcula sobre el
 * conjunto filtrado completo, no de estas filas: se pide **una**. Antes eran 500
 * (~940 KB por request) y el único motivo de pedirlas era el cálculo local de
 * respaldo.
 *
 * Ese respaldo sigue existiendo, pero no a costa de pagar 500 filas siempre: si
 * la respuesta no trae los agregados nuevos (backend anterior a este slice), el
 * hook dispara **una** consulta de respaldo con `PANEL_FALLBACK_PAGE_SIZE` y
 * calcula sobre esas filas. Así el panel es exacto y liviano con el backend
 * nuevo, y sigue siendo correcto —y tan pesado como antes— con el viejo: no
 * depende del orden de despliegue.
 */
const PANEL_PAGE_SIZE = 1;

/** Filas del respaldo cuando el backend todavía no manda los agregados. */
const PANEL_FALLBACK_PAGE_SIZE = 500;

// El mes del panel es el de CARACAS, no el del navegador: la fecha de la orden es un
// instante y `getMonth()` la cubeta en el huso del operador. Entre las 20:00 y las
// 24:00 eso metía la orden del día en curso en el mes siguiente, y el 1º el panel
// abría en el mes equivocado. Una sola fuente de zona: `localMonthStr` (día Caracas).
const getMonthKey = (dateString: string) => {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return "";
  return localMonthStr(date);
};

const formatMonthLabel = (monthKey: string) => {
  const [year, month] = monthKey.split("-");
  const date = new Date(Number(year), Number(month) - 1, 1);
  return new Intl.DateTimeFormat("es-VE", { month: "long", year: "numeric" }).format(date);
};

/** Primer día del mes siguiente a `YYYY-MM`, en formato `YYYY-MM-DD`. */
const nextMonthFirstDay = (monthKey: string) => {
  const [year, month] = monthKey.split("-").map(Number);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
};

export function usePanel() {
  const { profile } = useAuthStore();
  const [selectedMonthKey, setSelectedMonthKey] = useState<string>(PANEL_SCOPE_MONTH);

  // Alcance del llamador: es el mismo en las dos consultas de abajo.
  const scopeParams = useMemo(() => {
    const cleanParams: Record<string, string> = { limit: String(PANEL_PAGE_SIZE) };
    if (profile?.id_group && profile.id_group !== "undefined" && profile.id_group !== "null") {
      cleanParams.id_group = profile.id_group;
    }
    if (profile?.pharmacyId && profile.pharmacyId !== "undefined" && profile.pharmacyId !== "null") {
      cleanParams.id_pharmacy = profile.pharmacyId;
    }
    return cleanParams;
  }, [profile?.id_group, profile?.pharmacyId]);

  /**
   * Consulta del alcance completo: alimenta el selector de meses, la curva y la
   * vista "todos los meses". Se cachea como el resto de la app (60 s) y no se
   * refetchea al cambiar de mes, así que la vista por defecto sigue siendo **un
   * solo fetch** al entrar al panel.
   */
  const baseQuery = useMemo(
    () => `/admin/Orders/SearchOrders?${new URLSearchParams(scopeParams)}`,
    [scopeParams],
  );

  const { data: baseResponse, isLoading: isBaseLoading } = useApiQuery<{
    orders: Order[];
    totals?: SearchOrdersTotals | null;
  }>(["panel-scope-v3", profile?.id_group, profile?.pharmacyId], baseQuery || "", {
    enabled: !!profile,
    staleTime: 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });

  /**
   * Consulta acotada al mes elegido.
   *
   * Antes, con un mes seleccionado, las tarjetas se recalculaban sobre las
   * primeras 500 filas del alcance: el número era una muestra, no el mes. Pedir
   * el rango hace que `totals` describa el mes exacto —y que el respaldo local,
   * si hiciera falta, también sea exacto, porque las filas ya son del mes.
   */
  const monthRange = useMemo(() => {
    if (selectedMonthKey === PANEL_SCOPE_MONTH) return null;
    return {
      start: businessDayStartIso(`${selectedMonthKey}-01`),
      end: businessDayStartIso(nextMonthFirstDay(selectedMonthKey)),
    };
  }, [selectedMonthKey]);

  const monthUrl = useMemo(() => {
    if (!monthRange) return "";
    const params = new URLSearchParams({
      ...scopeParams,
      "date.start": monthRange.start,
      "date.end": monthRange.end,
    });
    return `/admin/Orders/SearchOrders?${params}`;
  }, [monthRange, scopeParams]);

  const { data: monthResponse, isLoading: isMonthLoading } = useApiQuery<{
    orders: Order[];
    totals?: SearchOrdersTotals | null;
  }>(["panel-month-v3", profile?.id_group, profile?.pharmacyId, selectedMonthKey], monthUrl, {
    enabled: !!profile && !!monthRange,
    staleTime: 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });

  const isMonthSelection = selectedMonthKey !== PANEL_SCOPE_MONTH;
  const active = isMonthSelection ? monthResponse : baseResponse;

  /**
   * ¿El backend contestó sin los agregados nuevos? Entonces hay que volver a
   * pedir la página ancha para poder calcular el respaldo con las filas.
   *
   * Se mira una sola clave (`clients`): los cinco campos entran juntos en el
   * mismo envelope, así que su ausencia significa «backend anterior» y no
   * «backend nuevo con un campo faltante».
   */
  // Un backend sin \`totals\` (o con \`totals: null\`) también es un backend viejo:
  // si la condición exigiera que \`totals\` exista, ese caso no pediría el respaldo
  // y las tarjetas se calcularían sobre la única fila que se pide ahora.
  const needsLegacyPage = !!active && active.totals?.clients === undefined;

  const fallbackUrl = useMemo(() => {
    const base = isMonthSelection ? monthUrl : baseQuery;
    if (!base || !needsLegacyPage) return "";
    const params = new URLSearchParams(base.split("?")[1] ?? "");
    params.set("limit", String(PANEL_FALLBACK_PAGE_SIZE));
    return `/admin/Orders/SearchOrders?${params}`;
  }, [isMonthSelection, monthUrl, baseQuery, needsLegacyPage]);

  const { data: fallbackResponse } = useApiQuery<{
    orders: Order[];
    totals?: SearchOrdersTotals | null;
  }>(
    ["panel-scope-fallback", profile?.id_group, profile?.pharmacyId, selectedMonthKey],
    fallbackUrl,
    {
      enabled: !!profile && needsLegacyPage,
      staleTime: 60_000,
      refetchOnMount: true,
      refetchOnWindowFocus: false,
    },
  );

  const totals = active?.totals ?? null;
  // Con el backend viejo las filas de la consulta angosta no sirven para el
  // respaldo: se usan las de la consulta ancha (y mientras llega, ninguna).
  const rows = needsLegacyPage ? (fallbackResponse?.orders ?? []) : (active?.orders ?? []);
  const scopeRows = needsLegacyPage
    ? (fallbackResponse?.orders ?? [])
    : (baseResponse?.orders ?? []);

  // ── Selector de meses ────────────────────────────────────────────────────
  // Sale de `by_month` del alcance completo, no de las filas: un alcance con más
  // de 500 órdenes en un mes dejaba meses afuera del selector en silencio.
  const monthOptions = useMemo(() => {
    const keys = new Set<string>();
    for (const bucket of baseResponse?.totals?.by_month ?? []) {
      if (bucket.month) keys.add(bucket.month);
    }
    if (keys.size === 0) {
      scopeRows.forEach((order) => {
        const orderDate = order.date || (order as any).fecha;
        const monthKey = orderDate ? getMonthKey(orderDate) : "";
        if (monthKey) keys.add(monthKey);
      });
    }
    return Array.from(keys)
      .sort((a, b) => b.localeCompare(a))
      .map((key) => ({ key, label: formatMonthLabel(key) }));
  }, [baseResponse?.totals?.by_month, scopeRows]);

  useEffect(() => {
    if (monthOptions.length === 0) return;
    setSelectedMonthKey((current) => current || PANEL_SCOPE_MONTH);
  }, [monthOptions]);

  // ── Agregados por mes (curva y tendencia) ────────────────────────────────
  // Siempre sobre el alcance completo: la curva muestra todos los meses aunque
  // el selector esté en uno.
  const ordersByMonth = useMemo(() => {
    const fromServer = baseResponse?.totals?.by_month;
    if (fromServer && fromServer.length > 0) {
      return fromServer.map((bucket) => ({
        month: bucket.month,
        orders: bucket.orders,
        sales: bucket.sales,
      }));
    }
    const map = new Map<string, { orders: number; sales: number }>();
    scopeRows.forEach((order) => {
      const orderDate = order.date || (order as any).fecha;
      const mk = orderDate ? getMonthKey(orderDate) : "";
      if (!mk) return;
      const val = order.totalreal !== undefined ? order.totalreal : (order as any).total_real;
      const existing = map.get(mk) || { orders: 0, sales: 0 };
      existing.orders += 1;
      existing.sales += Number(val) || 0;
      map.set(mk, existing);
    });
    return Array.from(map.entries())
      .map(([month, data]) => ({ month, ...data }))
      .sort((a, b) => a.month.localeCompare(b.month));
  }, [baseResponse?.totals?.by_month, scopeRows]);

  const trends = useMemo(() => {
    if (ordersByMonth.length < 2) return { salesGrowth: 0, ordersGrowth: 0, usersGrowth: 0 };
    const current = ordersByMonth[ordersByMonth.length - 1];
    const previous = ordersByMonth[ordersByMonth.length - 2];
    const salesGrowth =
      previous.sales > 0 ? ((current.sales - previous.sales) / previous.sales) * 100 : 0;
    const ordersGrowth =
      previous.orders > 0 ? ((current.orders - previous.orders) / previous.orders) * 100 : 0;
    return { salesGrowth, ordersGrowth, usersGrowth: 0 };
  }, [ordersByMonth]);

  const salesTrend = useMemo(() => {
    return ordersByMonth.map((bucket) => ({
      month: formatMonthLabel(bucket.month).split(" de ")[0],
      ventas: bucket.sales,
      ordenes: bucket.orders,
    }));
  }, [ordersByMonth]);

  // ── Tarjetas ─────────────────────────────────────────────────────────────
  // Todas prefieren el número del servidor y caen al cálculo sobre las filas
  // (que con un mes elegido ya son las del mes) cuando el backend no lo manda.

  const scopeNumbers = useMemo(
    () => panelScopeNumbers(totals, selectedMonthKey),
    [totals, selectedMonthKey],
  );

  const totalSales = useMemo(() => {
    if (scopeNumbers) return scopeNumbers.totalSales;
    return rows.reduce((sum, order) => {
      const val = order.totalreal !== undefined ? order.totalreal : (order as any).total_real;
      return sum + (Number(val) || 0);
    }, 0);
  }, [scopeNumbers, rows]);

  const totalOrders = useMemo(() => {
    if (scopeNumbers) return scopeNumbers.totalOrders;
    return new Set(rows.map((order) => order.id)).size;
  }, [scopeNumbers, rows]);

  const totalUsers = useMemo(() => {
    if (typeof totals?.clients === "number") return totals.clients;
    return new Set(
      rows.map(
        (order) => order.client?.id || order.client?.documento || order.client?.email,
      ),
    ).size;
  }, [totals?.clients, rows]);

  const canceledOrders = useMemo(() => {
    if (typeof totals?.cancelled === "number") return totals.cancelled;
    return rows.filter((order) => {
      const status = (order.saleStatus || (order as any).sale_status) as any;
      return (
        status === "Cancelled" ||
        status === "Canceled" ||
        status === "cancelada" ||
        status === "CANCELADA"
      );
    }).length;
  }, [totals?.cancelled, rows]);

  const saleTypeCounts = useMemo<SaleTypeCounts>(() => {
    const fromServer = totals?.sale_types;
    if (
      fromServer &&
      typeof fromServer.delivery === "number" &&
      typeof fromServer.pickup === "number" &&
      typeof fromServer.local === "number"
    ) {
      return {
        delivery: fromServer.delivery,
        pickup: fromServer.pickup,
        local: fromServer.local,
      };
    }
    const counts: SaleTypeCounts = { delivery: 0, pickup: 0, local: 0 };
    rows.forEach((order) => {
      const type = (order.saleType || (order as any).sale_type)?.trim()?.toLowerCase();
      if (type === "delivery" || type === "marketplace") counts.delivery += 1;
      else if (type === "pick up" || type === "pickup") counts.pickup += 1;
      else if (type === "local") counts.local += 1;
    });
    return counts;
  }, [totals?.sale_types, rows]);

  const topProducts = useMemo(() => {
    const fromServer = totals?.top_products;
    if (fromServer && fromServer.length > 0) {
      return fromServer.slice(0, 5).map((product) => ({
        id: product.name,
        name: product.name,
        quantity: product.quantity,
      }));
    }
    const productMap = new Map<string, { id: string; name: string; quantity: number }>();
    rows.forEach((order) => {
      const medications = order.medications || (order as any).medicines || [];
      medications.forEach((medication: any) => {
        const key = medication.name;
        if (!key) return;
        const qty = Number(medication.quantity) || 0;
        const existing = productMap.get(key);
        if (existing) {
          existing.quantity += qty;
        } else {
          productMap.set(key, { id: key, name: medication.name, quantity: qty });
        }
      });
    });
    return Array.from(productMap.values())
      .sort((a, b) => {
        if (b.quantity !== a.quantity) return b.quantity - a.quantity;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 5);
  }, [totals?.top_products, rows]);

  return {
    profile,
    totalSales,
    totalOrders,
    totalUsers,
    canceledOrders,
    saleTypeCounts,
    topProducts,
    monthOptions,
    selectedMonthKey,
    setSelectedMonthKey,
    isLoading: isBaseLoading || (isMonthSelection && isMonthLoading),
    totalOrdersCount: rows.length,
    trends,
    salesTrend,
  };
}
