import { useEffect, useMemo, useState } from "react";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { useApiQuery } from "@/modules/core/hooks/useApi";
import { localMonthStr } from "@/modules/core/utils/date";
import type { SearchOrdersTotals } from "@/modules/orders/hooks/useOrders";
import type { Order } from "@/modules/orders/types/orders";
import { panelScopeNumbers } from "../lib/scopeTotals";

export type SaleTypeCounts = {
  delivery: number;
  pickup: number;
  local: number;
};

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

export function usePanel() {
  const { profile } = useAuthStore();
  const [selectedMonthKey, setSelectedMonthKey] = useState("all");

  // Query única — sin type_sale para traer TODAS las órdenes (locales + marketplace)
  //
  // El `limit` sigue en 500 a propósito: los agregados que NO están en `totals`
  // (tipos de venta, productos más vendidos, meses y tendencia) todavía se
  // calculan recorriendo estas filas, y bajarlo recortaría esos números. Cuando
  // exista el endpoint de agregación por alcance se pueden sacar de ahí y esta
  // query pasa a pedir una página chica.
  const ordersQuery = useMemo(() => {
    const cleanParams: Record<string, string> = {
      limit: "500",
    };
    if (profile?.id_group && profile.id_group !== "undefined" && profile.id_group !== "null") {
      cleanParams.id_group = profile.id_group;
    }
    if (profile?.pharmacyId && profile.pharmacyId !== "undefined" && profile.pharmacyId !== "null") {
      cleanParams.id_pharmacy = profile.pharmacyId;
    }
    const params = new URLSearchParams(cleanParams);
    return `/admin/Orders/SearchOrders?${params}`;
  }, [profile?.id_group, profile?.pharmacyId]);

  // Un solo fetch al entrar, y ninguno al volver a la pantalla dentro de la
  // ventana fresca del resto de la app (60 s, `modules/core/providers`).
  //
  // Antes había tres disparadores para el mismo request: el `staleTime` en 0
  // (todo dato nacía viejo, así que cada remontaje refetcheaba), un `useEffect`
  // que refetcheaba cuando llegaba el perfil, y el propio cambio de queryKey al
  // hidratarse `profile` (que ya lanza el fetch nuevo). El refetch manual de un
  // query en vuelo cancela y reinicia el request, así que era un segundo
  // `SearchOrders?limit=500` con la misma URL que el que ya estaba corriendo.
  //
  // `enabled: !!profile` saca el otro request de más: con el perfil todavía en
  // null la query pedía 500 órdenes SIN `id_group`/`id_pharmacy` (todo el
  // sistema) y ese resultado se descartaba milisegundos después, cuando la
  // queryKey cambiaba al perfil real. Sin perfil no hay alcance que consultar.
  const { data: response, isLoading } = useApiQuery<{
    orders: Order[];
    totals?: SearchOrdersTotals | null;
  }>(["panel-stats-v2", profile?.id_group, profile?.pharmacyId], ordersQuery || "", {
    enabled: !!profile,
    staleTime: 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });
  const orders = response?.orders ?? [];

  // Pendiente de endpoint de agregación: los números de abajo se calculan sobre
  // las filas cargadas (tope 500), no sobre el conjunto completo, y el envelope
  // no los manda. No se inventan ni se aproximan con `totals` porque su
  // definición no coincide (ver el reporte del cambio).
  const monthOptions = useMemo(() => {
    const monthKeys = new Set<string>();
    orders.forEach((order) => {
      const orderDate = order.date || (order as any).fecha;
      const monthKey = orderDate ? getMonthKey(orderDate) : "";
      if (monthKey) monthKeys.add(monthKey);
    });
    return Array.from(monthKeys)
      .sort((a, b) => b.localeCompare(a))
      .map((key) => ({ key, label: formatMonthLabel(key) }));
  }, [orders]);

  // Keep "all" as default to show all lifetime stats by default unless explicitly chosen otherwise
  useEffect(() => {
    if (monthOptions.length === 0) return;
    setSelectedMonthKey((current) => current || "all");
  }, [monthOptions]);

  const filteredOrders = useMemo(() => {
    if (selectedMonthKey === "all") return orders;
    return orders.filter((order) => {
      const orderDate = order.date || (order as any).fecha;
      return orderDate ? getMonthKey(orderDate) === selectedMonthKey : false;
    });
  }, [orders, selectedMonthKey]);

  // "Total de Ordenes" y "Total de Ventas" describen todo el alcance, así que
  // salen de `totals` (lo calcula el servidor sobre el conjunto filtrado
  // completo). Con un mes elegido, o con un backend que no manda `totals`,
  // vuelven al cálculo sobre las filas cargadas: `totals` no responde "un mes".
  const scopeNumbers = useMemo(
    () => panelScopeNumbers(response?.totals, selectedMonthKey),
    [response?.totals, selectedMonthKey]
  );

  const totalSales = useMemo(
    () =>
      scopeNumbers?.totalSales ??
      filteredOrders.reduce((sum, order) => {
        const val = order.totalreal !== undefined ? order.totalreal : (order as any).total_real;
        return sum + (Number(val) || 0);
      }, 0),
    [scopeNumbers, filteredOrders]
  );

  const totalOrders = useMemo(
    () => scopeNumbers?.totalOrders ?? new Set(filteredOrders.map((order) => order.id)).size,
    [scopeNumbers, filteredOrders]
  );

  const totalUsers = useMemo(
    () =>
      new Set(
        filteredOrders.map(
          (order) => order.client?.id || order.client?.documento || order.client?.email
        )
      ).size,
    [filteredOrders]
  );

  const canceledOrders = filteredOrders.filter((order) => {
    const status = (order.saleStatus || (order as any).sale_status) as any;
    return status === "Cancelled" || status === "Canceled" || status === "cancelada" || status === "CANCELADA";
  }).length;

  const saleTypeCounts = useMemo<SaleTypeCounts>(() => {
    const counts: SaleTypeCounts = { delivery: 0, pickup: 0, local: 0 };
    filteredOrders.forEach((order) => {
      const type = (order.saleType || (order as any).sale_type)?.trim()?.toLowerCase();
      if (type === "delivery" || type === "marketplace") counts.delivery += 1;
      else if (type === "pick up" || type === "pickup") counts.pickup += 1;
      else if (type === "local") counts.local += 1;
    });
    return counts;
  }, [filteredOrders]);

  const topProducts = useMemo(() => {
    const productMap = new Map<string, { id: string; name: string; quantity: number }>();
    filteredOrders.forEach((order) => {
      const medications = order.medications || (order as any).medicines || [];
      medications.forEach((medication: any) => {
        const key = medication.name;
        if (!key) return;
        const qty = Number(medication.quantity) || 0;
        const existing = productMap.get(key);
        if (existing) {
          existing.quantity += qty;
        } else {
          productMap.set(key, {
            id: key,
            name: medication.name,
            quantity: qty,
          });
        }
      });
    });
    return Array.from(productMap.values())
      .sort((a, b) => {
        if (b.quantity !== a.quantity) return b.quantity - a.quantity;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 5);
  }, [filteredOrders]);

  const ordersByMonth = useMemo(() => {
    const map = new Map<string, { orders: number; sales: number }>();
    orders.forEach((order) => {
      const orderDate = order.date || (order as any).fecha;
      const mk = orderDate ? getMonthKey(orderDate) : "";
      if (!mk) return;
      const val = order.totalreal !== undefined ? order.totalreal : (order as any).total_real;
      const existing = map.get(mk) || { orders: 0, sales: 0 };
      existing.orders += 1;
      existing.sales += Number(val) || 0;
      map.set(mk, existing);
    });
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [orders]);

  const trends = useMemo(() => {
    if (ordersByMonth.length < 2) return { salesGrowth: 0, ordersGrowth: 0, usersGrowth: 0 };
    const current = ordersByMonth[ordersByMonth.length - 1];
    const previous = ordersByMonth[ordersByMonth.length - 2];
    const salesGrowth = previous[1].sales > 0 ? ((current[1].sales - previous[1].sales) / previous[1].sales) * 100 : 0;
    const ordersGrowth = previous[1].orders > 0 ? ((current[1].orders - previous[1].orders) / previous[1].orders) * 100 : 0;
    return { salesGrowth, ordersGrowth, usersGrowth: 0 };
  }, [ordersByMonth]);

  const salesTrend = useMemo(() => {
    return ordersByMonth.map(([month, data]) => ({
      month: formatMonthLabel(month).split(" de ")[0],
      ventas: data.sales,
      ordenes: data.orders,
    }));
  }, [ordersByMonth]);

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
    isLoading,
    totalOrdersCount: orders.length,
    trends,
    salesTrend,
  };
}
