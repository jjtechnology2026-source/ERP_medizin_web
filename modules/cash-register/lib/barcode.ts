// Normalizacion del codigo de barra del carrito.
//
// Un solo caracter invisible en el codigo de barra rompe la venta DESPUES de
// que la maquina fiscal imprimio: el backend busca la fila de inventario por
// `bar_code` exacto, no la encuentra y aborta el pipeline de la orden con
// `decrease_inventory: product has no inventory row`. Resultado real en
// produccion (Farma Aloandra, 30/11/2026): comprobante impreso, venta con
// `sale_status: PipelineFailed`, HTTP 400 en el POS y una orden reprocesada
// cientos de veces sin poder descontar stock.
//
// El codigo que se guardo en esa orden fue `" 7702133445095"` (espacio al
// inicio) mientras el inventario tiene `"7702133445095"`. El inventario estaba
// bien: el que sobraba era el caracter.
//
// Se normaliza en el borde del carrito (y de nuevo en los payloads) porque el
// codigo entra por cuatro caminos distintos: busqueda, agregado manual,
// escaner y presupuesto hidratado. Normalizar en uno solo deja los otros tres
// con el defecto.

/**
 * Codigo de barra canonico: sin espacios ni caracteres de ancho cero en los
 * extremos, y sin separadores invisibles en el medio.
 *
 * NO se tocan los separadores visibles (`000-52465` sigue siendo un codigo
 * distinto de `00052465`): dos documentos distintos no pueden colapsar en el
 * mismo codigo.
 */
export function normalizeBarcode(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();
}

/**
 * `true` cuando el codigo sirve para identificar el producto.
 *
 * Un carrito sin codigo de barra no puede registrarse ni descontar stock: el
 * backend lo rechaza y, si la fiscal ya imprimio, la venta queda en el papel y
 * no en el sistema. Se rechaza antes, cuando todavia no hay comprobante.
 */
export function hasUsableBarcode(value: unknown): boolean {
  return normalizeBarcode(value).length > 0;
}
