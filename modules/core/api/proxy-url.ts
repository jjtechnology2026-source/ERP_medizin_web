/**
 * Validación de lo que el cliente le manda a `POST /api/proxy`.
 *
 * El proxy reemite contra `NEXT_PUBLIC_API_URL + url` con el Bearer de la sesión
 * puesto por el servidor. Si `url` puede ser cualquier cosa, la concatenación es
 * el agujero: `https://medizins.com` + `@atacante.com/x` da
 * `https://medizins.com@atacante.com/x`, que axios parsea con `medizins.com` como
 * userinfo y `atacante.com` como host — el token del cajero termina en un host
 * ajeno. Por eso acá sólo pasa un **path** del API: empieza con `/`, no es
 * protocol-relative (`//`), no trae barras invertidas ni caracteres de control.
 *
 * Se valida también el método: el proxy no es un cliente HTTP genérico, es la
 * puerta del ERP, y `TRACE`/`CONNECT` no tienen por qué existir.
 */

/** Métodos que el ERP usa de verdad contra el backend. */
export const METODOS_DEL_PROXY = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export type MetodoDelProxy = (typeof METODOS_DEL_PROXY)[number];

export type PeticionDeProxy =
  | { ok: true; url: string; method: MetodoDelProxy }
  | { ok: false; message: string };

/** Caracteres de control (incluye `\n` y `\r`, que cortan headers). */
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Un `url` legítimo es un path del API: `/admin/facturas`, `/Orders/SearchOrders`.
 * Todo lo demás se rechaza antes de tocar axios.
 */
export function esPathDelApi(url: unknown): url is string {
  if (typeof url !== "string" || url.length === 0) return false;
  if (!url.startsWith("/")) return false;
  if (url.startsWith("//")) return false; // protocol-relative: otro host
  if (url.includes("\\")) return false; // `\` se normaliza a `/` en varios parsers
  if (CONTROL.test(url)) return false;
  return true;
}

export function validarPeticionDeProxy(input: {
  url?: unknown;
  method?: unknown;
}): PeticionDeProxy {
  if (!esPathDelApi(input.url)) {
    return {
      ok: false,
      message: "El proxy sólo acepta paths del API (empezando con /).",
    };
  }

  const metodo = (input.method ?? "GET") as unknown;
  if (typeof metodo !== "string") {
    return { ok: false, message: "Método HTTP inválido." };
  }
  const normalizado = metodo.toUpperCase();
  if (!(METODOS_DEL_PROXY as readonly string[]).includes(normalizado)) {
    return { ok: false, message: `Método HTTP no permitido: ${normalizado}` };
  }

  return {
    ok: true,
    url: input.url,
    method: normalizado as MetodoDelProxy,
  };
}
