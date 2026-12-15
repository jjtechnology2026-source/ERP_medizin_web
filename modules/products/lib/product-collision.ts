/**
 * Detección del rechazo por colisión de EAN en el alta de producto.
 *
 * El backend (`POST /Medications/Create`) responde un `Validation` con la forma
 * `El código {barCode} ya pertenece a otro producto ({name}). No se creó el
 * duplicado: ...`. Solo ese mensaje abre el modal de "producto ya existe"; el
 * resto de errores del alta sigue mostrándose inline en el formulario.
 *
 * Puro: sin React, sin store, sin efectos.
 */

export interface ProductCollision {
  barCode: string;
  productName: string;
}

const COLLISION_PATTERN =
  /El código\s+(.+?)\s+ya pertenece a otro producto\s*\((.+?)\)\./u;

/**
 * Devuelve el código y el nombre del producto existente cuando `message` es el
 * rechazo por duplicado; `null` para cualquier otro mensaje.
 */
export function parseProductCollision(
  message: string | null | undefined,
): ProductCollision | null {
  if (typeof message !== "string" || message.trim() === "") return null;
  const match = message.match(COLLISION_PATTERN);
  if (!match) return null;
  const barCode = match[1].trim();
  const productName = match[2].trim();
  if (!barCode || !productName) return null;
  return { barCode, productName };
}
