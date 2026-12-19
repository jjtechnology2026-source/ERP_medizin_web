/**
 * Aritmética de la página de facturas (T6, spec S1).
 *
 * La pantalla pedía el período entero y cortaba el array en el navegador: 5.268
 * facturas ≈ 3,6 MB por visita en la farmacia más grande. Ahora pide una ventana
 * (`limit`/`offset`) y la tabla se arma con lo que el servidor devolvió, más
 * `total`/`has_more` del envelope paginado.
 *
 * Este módulo **no importa nada** —ni siquiera tipos— a propósito: así el test
 * corre con `node --test <ruta>` sin el loader de alias de `test/`. Todo lo que
 * necesita número o forma de dato entra por parámetro.
 */

/** Filas por página. El pedido, el paginador y las etiquetas usan este tamaño. */
export const FACTURAS_POR_PAGINA = 20;

/**
 * «Estado» del documento en la pantalla de facturas: todas, con nota de crédito
 * o sin ninguna.
 */
export type FacturaEstadoFilter = "all" | "con-nc" | "sin-nc";

/**
 * Fragmento de query del filtro «Estado», listo para esparcir en los filtros.
 *
 * El estado del documento **no es una columna de la factura**: se resuelve
 * cruzando `nota_credito`, así que lo aplica el servidor (`con_nota_credito`) y
 * el navegador nunca lo aplica sobre la página que ya bajó — sobre 20 filas de
 * 5.268 respondería por 20. Esa fue la razón de retirar el filtro en T6.
 *
 * «Todas» devuelve un objeto **vacío**, no `{ con_nota_credito: undefined }`: el
 * pedido sin filtro sigue siendo el de siempre (S3).
 */
export function facturaEstadoFiltro(
  estado: FacturaEstadoFilter | undefined,
): { con_nota_credito?: boolean } {
  if (estado === "con-nc") return { con_nota_credito: true };
  if (estado === "sin-nc") return { con_nota_credito: false };
  return {};
}

/** Ventana que se le pide al servidor. */
export interface FacturaPageParams {
  limit: number;
  offset: number;
}

/** Lo que el envelope paginado trae, ya separado de su envoltorio. */
export interface FacturaPageEnvelope {
  /** Filas de la página, sin interpretar: el servicio les aplica su mapeo. */
  filas: unknown[];
  /** Filas del mismo filtro, sin ventana (`total` del envelope). */
  total: number;
  /** `true` cuando hay al menos una fila después de esta página. */
  has_more: boolean;
}

/** Estado del paginador que la tabla muestra en la barra inferior. */
export interface FacturasPaginador {
  page: number;
  totalPages: number;
  /** Índice 1-based de la primera fila de la página; 0 si no hay filas. */
  desde: number;
  /** Índice 1-based de la última fila de la página; 0 si no hay filas. */
  hasta: number;
  hayAnterior: boolean;
  haySiguiente: boolean;
}

/** Tamaño de página usable: un valor no finito o menor que 1 cae en el default. */
function tamanoPagina(pageSize: number): number {
  if (!Number.isFinite(pageSize) || pageSize < 1) return FACTURAS_POR_PAGINA;
  return Math.trunc(pageSize);
}

/** Página 1-based: un 0, un negativo o un NaN es la primera página. */
function paginaValida(page: number): number {
  if (!Number.isFinite(page) || page < 1) return 1;
  return Math.trunc(page);
}

/** Un `offset`/`rows`/`total` que no sirve como índice se lee como 0. */
function noNegativo(valor: number): number {
  if (!Number.isFinite(valor) || valor <= 0) return 0;
  return Math.trunc(valor);
}

/**
 * Ventana de la página 1-based `page` para páginas de `pageSize` filas.
 *
 * `limit` y `offset` salen siempre juntos y de acá: `offset` suelto es HTTP 400
 * (L5/D2) y `limit: 0` también (L5/D3), así que no hay forma de armar ese pedido
 * desde el paginador. El `offset` es siempre un múltiplo exacto de `limit` y
 * nunca negativo, aunque la página venga de un estado raro.
 */
export function facturaPageParams(
  page: number,
  pageSize: number = FACTURAS_POR_PAGINA,
): FacturaPageParams {
  const limit = tamanoPagina(pageSize);
  return { limit, offset: (paginaValida(page) - 1) * limit };
}

/** Página 1-based en la que arranca `offset`; inversa de `facturaPageParams`. */
export function paginaDeOffset(
  offset: number,
  pageSize: number = FACTURAS_POR_PAGINA,
): number {
  return Math.trunc(noNegativo(offset) / tamanoPagina(pageSize)) + 1;
}

/**
 * Arranque de la ventana siguiente: una página entera después de `offset`.
 *
 * No decide si se puede avanzar —eso lo dice `has_more` (`hayPaginaSiguiente`)—
 * sólo calcula el `offset` que se pediría si el operador toca «Siguiente».
 */
export function siguienteOffset(
  offset: number,
  pageSize: number = FACTURAS_POR_PAGINA,
): number {
  return noNegativo(offset) + tamanoPagina(pageSize);
}

/**
 * ¿El paginador puede avanzar? Lo dice `has_more` del envelope, no el número de
 * filas de esta página: una página llena que reporta `has_more: false` es la
 * última (mirar `rows === limit` ofrecería una página vacía de más), y una
 * página corta no prueba el final (un tope de 500 filas recorta la página sin
 * que se acaben las facturas). `total` sólo evita saltar más allá de la última
 * fila cuando el flag quedó desfasado porque una fila se borró entre páginas.
 */
export function hayPaginaSiguiente(
  hasMore: boolean,
  total: number,
  offset: number,
  pageSize: number = FACTURAS_POR_PAGINA,
): boolean {
  if (hasMore !== true) return false;
  // La página siguiente arranca en `offset + limit`: sólo existe si ese arranque
  // cae antes de la última fila del mismo filtro.
  return noNegativo(offset) + tamanoPagina(pageSize) < noNegativo(total);
}

/**
 * Páginas que entran en `total` filas. La última puede venir incompleta (137
 * facturas en páginas de 20 son 7 páginas, no 6) y un listado vacío sigue siendo
 * «página 1 de 1»: un «de 0» en la barra no significa nada.
 */
export function paginasTotales(
  total: number,
  pageSize: number = FACTURAS_POR_PAGINA,
): number {
  const limit = tamanoPagina(pageSize);
  return Math.max(1, Math.ceil(noNegativo(total) / limit));
}

/** Todo lo que la barra del paginador necesita, derivado de una sola vez. */
export function paginadorFacturas(
  entrada: {
    /** Página pedida, 1-based. */
    page: number;
    /** `total` del envelope. */
    total: number;
    /** `has_more` del envelope. */
    hasMore: boolean;
    /** Filas que devolvió el servidor en esta página. */
    rows: number;
  },
  pageSize: number = FACTURAS_POR_PAGINA,
): FacturasPaginador {
  const page = paginaValida(entrada.page);
  const { limit, offset } = facturaPageParams(page, pageSize);
  const rows = noNegativo(entrada.rows);

  return {
    page,
    totalPages: paginasTotales(entrada.total, limit),
    desde: rows > 0 ? offset + 1 : 0,
    hasta: rows > 0 ? offset + rows : 0,
    hayAnterior: page > 1,
    haySiguiente: hayPaginaSiguiente(entrada.hasMore, entrada.total, offset, limit),
  };
}

/**
 * Abre el envelope paginado del backend.
 *
 * Con `limit` el endpoint responde `{ success, data, message, total, has_more }`
 * (`ApiResponsePaginada`). Sin `total`/`has_more` la respuesta es la histórica —
 * el listado completo, o un array pelado— y **no se puede** inventar la página:
 * `total = filas.length` diría «1 de 1» sobre las 5.268 facturas de la ventana,
 * que es exactamente el payload que S1 existe para dejar de bajar. Un contrato
 * así se rechaza con la causa; el error se ve en la pantalla en vez de una
 * página corta que miente.
 */
export function desglosarPaginaFacturas(entrada: unknown): FacturaPageEnvelope {
  const envelope = entrada as
    | { data?: unknown; total?: unknown; has_more?: unknown }
    | null
    | undefined;

  const total = envelope?.total;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
    throw new Error(
      "facturas: la respuesta no trae un `total` válido; el servidor devolvió el listado completo en vez de una página y sin `total` no se puede paginar",
    );
  }

  const has_more = envelope?.has_more;
  if (typeof has_more !== "boolean") {
    throw new Error(
      "facturas: la respuesta trae `total` pero no `has_more`; sin ese flag el botón «Siguiente» no se puede verificar",
    );
  }

  return {
    filas: Array.isArray(envelope?.data) ? envelope.data : [],
    total,
    has_more,
  };
}
