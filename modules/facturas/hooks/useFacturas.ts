"use client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { facturasService } from "../api/facturas.service";
import type { FacturaFilters } from "../types";

/**
 * Una página de facturas (spec S1).
 *
 * La clave de la query incluye `limit`/`offset`, así que cambiar de página —o de
 * filtro, que vuelve a la página 1— dispara otro pedido en vez de recortar un
 * array. `keepPreviousData` deja las filas de la página anterior mientras llega
 * la nueva: la tabla no se vacía entre páginas.
 *
 * `total` y `has_more` son del servidor, nunca derivados de `facturas.length`:
 * con una página en memoria ese número es el tamaño de la página, no el del
 * período.
 */
export function useFacturas(filtros: FacturaFilters) {
  const query = useQuery({
    queryKey: ["facturas", filtros],
    queryFn: () => facturasService.list(filtros),
    enabled: !!filtros.pharmacy_id,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });

  return {
    facturas: query.data?.items ?? [],
    total: query.data?.total ?? 0,
    hasMore: query.data?.has_more ?? false,
    isLoading: query.isLoading,
    /** `true` en cualquier pedido en vuelo, también al cambiar de página. */
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}
