// Base del API del backend para el sidecar (T11/S28, item 4 de la ronda).
//
// POR QUE UN HELPER: Next inlinea `process.env.NEXT_PUBLIC_API_URL` en el build,
// tambien en los chunks del servidor. El shell de Tauri exporta la URL con la que
// se configuro la terminal (`api_base_url()` en `src-tauri/src/lib.rs`, variable
// `MARA_POS_API_URL`), y esa variable de runtime se ignoraba porque el valor del
// build ya estaba escrito en el codigo.
//
// Se lee primero `MARA_POS_API_URL` (runtime, no se inlinea porque no lleva el
// prefijo NEXT_PUBLIC_), despues `process.env.NEXT_PUBLIC_API_URL` (que Next si
// inlinea como respaldo del build) y se recortan espacios y barras finales.

/** Recorta espacios y barras finales: la base se concatena con paths `/...`. */
function normalizar(valor: string | undefined): string {
  return typeof valor === "string" ? valor.trim().replace(/\/+$/, "") : "";
}

/**
 * Base del API del backend, o `""` si no hay ninguna configurada.
 *
 * Se llama en cada request (no se cachea a nivel de modulo) para que el valor de
 * runtime del sidecar se lea siempre del entorno del proceso.
 */
export function apiBaseUrl(): string {
  const deRuntime = normalizar(process.env.MARA_POS_API_URL);

  if (deRuntime !== "") {
    return deRuntime;
  }

  return normalizar(process.env.NEXT_PUBLIC_API_URL);
}
