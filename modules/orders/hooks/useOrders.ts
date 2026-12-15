import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import api from "@/modules/core/api/client";
import { buildDateRangeParams } from "@/modules/core/utils/date";

/**
 * Whole-scope return totals, broken down per product. `name` is
 * `detalle_nota_credito.descripcion`, the same string the UI sees as
 * `medications[].name`; `quantity` is exact and `amount_usd` is in the same
 * USD unit as `medications[].price * quantity`. Voided notes and orders outside
 * the sale scope are already excluded, and the rows sum to `sales_returned`, so
 * consumers only subtract: they must not re-derive or re-scale.
 */
export interface SearchOrdersReturn {
  name: string;
  quantity: number;
  amount_usd: number;
}

/**
 * Whole-scope money totals returned alongside the first page. They describe the
 * entire filtered set (per the backend's `search_orders_scope_sql`), not the
 * pages loaded so far, and are expressed in USD.
 *
 * `sales` is already net: `sales_gross - sales_returned`. `sales_gross` sums
 * `totalreal` over Completed/Paid orders; `sales_returned` is the sum of the
 * valid credit notes of those same orders.
 */
export interface SearchOrdersReturn {
  name: string;
  quantity: number;
  amount_usd: number;
}

/** Un tipo de venta del alcance, contado por el servidor. */
export interface SearchOrdersSaleTypes {
  delivery: number;
  pickup: number;
  local: number;
}

/**
 * Una cubeta mensual del alcance. `month` es `YYYY-MM` en el **mes Caracas** y
 * `sales` es **bruto** (`sum(totalreal)`), no el neto de `totals.sales`.
 */
export interface SearchOrdersMonthBucket {
  month: string;
  orders: number;
  sales: number;
}

/** Una fila del top de productos por **nombre**, no por código de barra. */
export interface SearchOrdersTopProduct {
  name: string;
  quantity: number;
}

export interface SearchOrdersTotals {
  orders: number;
  products: number;
  units: number;
  sales: number;
  sales_gross: number;
  sales_returned: number;
  /** Per-product returns; absent on older backends, in which case totals are gross. */
  returns?: SearchOrdersReturn[] | null;
  /**
   * Agregados del panel calculados sobre el conjunto filtrado completo. Los cinco
   * son **opcionales** a propósito: un backend anterior a este slice no los manda
   * y la pantalla tiene que seguir funcionando con el cálculo sobre las filas.
   */
  clients?: number;
  sale_types?: SearchOrdersSaleTypes | null;
  by_month?: SearchOrdersMonthBucket[] | null;
  top_products?: SearchOrdersTopProduct[] | null;
  /** Ventas anuladas del alcance (el resto de los agregados las excluye). */
  cancelled?: number;
}

export interface SearchOrdersResponse {
  orders: any[];
  next_cursor: string | null;
  has_more: boolean;
  total: number;
  totals?: SearchOrdersTotals | null;
}

const ITEMS_PER_PAGE = 20;

// ponytail: pre-fetch 2 pages ahead so navigation feels instant
const PREFETCH_PAGES = 2;

// The cashier filter runs over the pages already loaded, so picking one asks for the
// rest of the filtered set instead of the first couple of pages. Bounded: the loop
// stops the moment the backend reports no `next_cursor`.
const CASHIER_PAGE_BUDGET = 30;

export function useOrders(idGroup: string, idPharmacy: string) {
  const [filters, setFilters] = useState({
    id_group: idGroup,
    id_pharmacy: idPharmacy,
    date_start: "",
    date_end: "",
    type_sale: "",
    status: "",
    agent: "",
    // Busqueda libre sobre lo ya cargado: el backend no expone un parametro de
    // texto en SearchOrders, asi que se resuelve en el cliente igual que el
    // cajero (ver OrderListTable).
    search: "",
  });

  const prefetchRemaining = useRef(0);

  // The cashier dropdown lists the agents the backend knows for this scope, so a
  // cashier with no orders on screen can still be picked. The response shape is
  // optional on older backends; names already present in the list are merged in
  // below, so the select is never empty for an error.
  const cashiersQuery = useQuery({
    queryKey: [
      "orders-cashiers",
      idGroup,
      String(idPharmacy ?? ""),
      filters.date_start,
      filters.date_end,
    ],
    queryFn: async () => {
      const body: Record<string, string> = { id_group: idGroup };
      if (idPharmacy && idPharmacy !== "undefined") {
        body.id_pharmacy = String(idPharmacy);
      }
      // El handler compara `date < $end` (borde exclusivo): el fin es la medianoche
      // del día siguiente en Caracas, así «del 7 al 7» cubre el día completo.
      const range = buildDateRangeParams(
        { desde: filters.date_start, hasta: filters.date_end },
        "exclusive",
      );
      if (range.start) {
        body["date.start"] = range.start;
      }
      if (range.end) {
        body["date.end"] = range.end;
      }
      const response = await api.post<Array<{ name_agent?: string }>>(
        "/admin/Orders/SearchOrdersAgents",
        body,
      );
      return Array.isArray(response.data)
        ? response.data
            .map((row) => (row?.name_agent ?? "").trim())
            .filter((name) => name.length > 0)
        : [];
    },
    enabled: Boolean(idGroup),
    staleTime: 60_000,
    retry: false,
  });

  // Keep id_group and id_pharmacy updated if they change from props
  useEffect(() => {
    setFilters((prev) => ({
      ...prev,
      id_group: idGroup,
      id_pharmacy: idPharmacy,
    }));
  }, [idGroup, idPharmacy]);

  const buildParams = useCallback(
    (cursor: string | null): Record<string, string> => {
      const cleanParams: Record<string, string> = {
        limit: String(ITEMS_PER_PAGE),
      };

      if (cursor) {
        cleanParams.cursor = cursor;
      }
      if (filters.id_group && filters.id_group !== "undefined") {
        cleanParams.id_group = filters.id_group;
      }
      if (filters.id_pharmacy && filters.id_pharmacy !== "undefined") {
        cleanParams.id_pharmacy = filters.id_pharmacy;
      }
      // Mismo borde exclusivo que la query de agentes: un solo constructor.
      const range = buildDateRangeParams(
        { desde: filters.date_start, hasta: filters.date_end },
        "exclusive",
      );
      if (range.start) {
        cleanParams["date.start"] = range.start;
      }
      if (range.end) {
        cleanParams["date.end"] = range.end;
      }
      if (filters.type_sale) {
        cleanParams.type_sale = filters.type_sale;
      }
      if (filters.status) {
        cleanParams.status = filters.status;
      }

      return cleanParams;
    },
    [filters],
  );

  const query = useInfiniteQuery({
    queryKey: ["orders", filters],
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams(buildParams(pageParam));
      const response = await api.get<SearchOrdersResponse>(
        `/admin/Orders/SearchOrders?${params}`,
      );
      return response.data;
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    initialPageParam: null as string | null,
    staleTime: 30_000,
    refetchInterval: 60_000,
    // The global QueryClient disables refetch-on-focus (modules/core/providers/index.tsx:34) and a
    // hidden tab pauses the interval, so coming back to an open screen would keep showing the last
    // snapshot until the next tick. Opting in here is what makes "look at the screen" refresh it.
    refetchOnWindowFocus: true,
  });

  // Reset pre-fetch counter when filters change (triggers new query)
  useEffect(() => {
    prefetchRemaining.current = filters.agent
      ? CASHIER_PAGE_BUDGET
      : PREFETCH_PAGES;
  }, [filters]);

  // Pre-fetch next pages automatically when data arrives
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    if (
      hasNextPage &&
      !isFetchingNextPage &&
      prefetchRemaining.current > 0
    ) {
      prefetchRemaining.current--;
      fetchNextPage();
    }
  }, [
    query.data?.pages.length,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  ]);

  const orders = useMemo(
    () => query.data?.pages.flatMap((p) => p.orders ?? []) ?? [],
    [query.data],
  );

  const total = query.data?.pages[0]?.total ?? 0;

  // Backend agents first, then whichever names the loaded orders already carry.
  // Sorted so the dropdown does not reshuffle while pages arrive.
  const cashiers = useMemo(() => {
    const names = new Set<string>(cashiersQuery.data ?? []);
    for (const order of orders) {
      const name = (order?.nameAgent ?? "").trim();
      if (name) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [cashiersQuery.data, orders]);

  // Scope totals only need the first page: every page carries the same
  // whole-filter-set figures, so reading page 0 keeps them stable while the
  // infinite list keeps loading more rows.
  const totals = query.data?.pages[0]?.totals ?? null;

  return {
    orders,
    loading: query.isLoading,
    // `isLoading` is only true on the first load: during any refetch it is false, so it cannot be
    // used to show progress or to lock the refresh control. `isRefetching` is the narrow one: true
    // while a refresh (manual or the 60 s interval) is in flight, false while only a next page is
    // being prefetched.
    isRefetching: query.isRefetching,
    total,
    totals,
    cashiers,
    setFilters,
    filters,
    refresh: () => query.refetch(),
    fetchNextPage: query.fetchNextPage,
    hasNextPage: query.hasNextPage,
  };
}
