import type { FacturaEstadoFilter } from "./lib/facturas-paginacion";

export type { FacturaEstadoFilter };

export interface FacturaListItem {
  id: string;
  sesion_caja_id: string;
  pharmacy_id: string;
  usuario_id: string;
  numero_control: string;
  fecha_emision: string;
  cliente_nombre: string;
  cliente_rif: string;
  total_ves: number;
  total_usd: number;
  tasa_cambio: number;
  url_pdf: string | null;
  /**
   * Clase fiscal del comprobante que emitió el backend. Ausente en las filas
   * viejas, que son fiscales; `"no_fiscal"` identifica el modo `simple`.
   */
  tipo_comprobante?: "fiscal" | "no_fiscal" | null;
}

export interface FacturaDetail {
  id: string;
  sesion_caja_id: string;
  pharmacy_id: string;
  usuario_id: string;
  numero_control: string;
  fecha_emision: string;
  cliente_nombre: string;
  cliente_rif: string;
  cliente_correo?: string | null;
  cliente_direccion?: string | null;
  serie_fiscal?: string | null;
  total_ves: number;
  total_usd: number;
  tasa_cambio: number;
  base_imponible_ves: number;
  total_exento_ves: number;
  iva_porcentaje: number;
  iva_monto_ves: number;
  igtf_monto_ves: number;
  url_pdf: string | null;
  observaciones: string | null;
  detalles: FacturaDetalleItem[];
  transacciones: FacturaTransaccion[];
}

export interface FacturaTransaccion {
  id: string;
  tipo: string;
  metodo_pago: string;
  moneda: string;
  monto_original: number;
  monto_ves: number;
  tasa_cambio: number | null;
  descripcion: string | null;
  fecha_hora: string;
}

export interface FacturaDetalleItem {
  id: string;
  factura_id: string;
  producto_id?: string;
  descripcion: string;
  cantidad: number;
  precio_unitario_ves: number;
  iva_porcentaje: number;
  subtotal_ves: number;
}

export interface NotaCreditoResumen {
  id: string;
  factura_id: string;
  numero_control: string;
  fecha_emision: string;
  motivo: string;
  total_ves: number;
  total_usd: number;
}

/**
 * Una página de facturas, tal como la devuelve el envelope paginado del backend
 * (`ApiResponsePaginada`): las filas de la ventana más el total del filtro y si
 * queda algo después de esta página (spec S1).
 *
 * Sin `limit` el endpoint sigue devolviendo el listado completo sin `total` ni
 * `has_more` (S3); ese caso no se puede mostrar como página y el servicio lo
 * rechaza en vez de inventar el total.
 */
export interface FacturasPage {
  items: FacturaListItem[];
  /** Filas del mismo filtro, sin ventana. */
  total: number;
  /** `true` cuando hay al menos una fila después de esta página. */
  has_more: boolean;
}

export interface FacturaFilters {
  pharmacy_id: string;
  search?: string;
  numero_control?: string;
  cliente_rif?: string;
  fecha_desde?: string;
  fecha_hasta?: string;
  /**
   * Filas de la página (1..=500). Obligatorio: la pantalla ya no puede pedir el
   * período entero — son hasta 3,6 MB por visita (spec S1). Los arma
   * `lib/facturas-paginacion.ts` y siempre junto a `offset` (L5/D2).
   */
  limit: number;
  /** Filas a saltar. Requiere `limit`: suelto es HTTP 400 (L5/D2). */
  offset: number;
  /**
   * «Estado» del documento: `true` = la factura tiene al menos una nota de
   * crédito vigente, `false` = no tiene ninguna. Ausente = todas.
   *
   * Lo aplica el servidor cruzando `nota_credito`: el navegador nunca recorta la
   * página con este valor. Lo arma `facturaEstadoFiltro` en
   * `lib/facturas-paginacion.ts`.
   */
  con_nota_credito?: boolean;
}
