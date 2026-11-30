// Motivo REAL que devuelve un backend, en texto que el cajero pueda accionar.
//
// Por que existe: el POS mostraba `Request failed with status code 400` —el
// mensaje generico de axios— mientras el backend si habia explicado el rechazo.
// El motivo se perdia en el camino, y con el se perdia la unica pista para
// arreglar una venta que ya estaba impresa en papel fiscal.
//
// El backend Rust del ERP responde el motivo en `message`, en `error` o en
// `detail` (las tres formas estan observadas en produccion), y el servicio
// fiscal (FastAPI) responde `detail` como texto en un `HTTPException` y como
// LISTA de objetos en un 422 de validacion. Un `String(lista)` produce
// "[object Object]", que es lo que veia la cajera en el modal de pago.

/** Claves donde los backends del ERP escriben el motivo, en orden de confianza. */
const MESSAGE_KEYS = [
  "message",
  "error",
  "detail",
  "details",
  "reason",
  "msg",
  "motivo",
  "descripcion",
] as const;

/** Envoltorios conocidos: el motivo real vive un nivel mas adentro. */
const NESTED_KEYS = ["data", "response", "resp", "body", "errors", "result", "nota"] as const;

/** Tope de recursion: un cuerpo anidado no puede colgar la UI. */
const MAX_DEPTH = 4;

function isHtml(text: string): boolean {
  return /^\s*(<!doctype|<\?xml|<html)/i.test(text);
}

/** Formatea un item de validacion de FastAPI/pydantic: `campo: motivo`. */
function pydanticItem(item: Record<string, unknown>): string | null {
  const msg = typeof item.msg === "string" ? item.msg.trim() : "";
  if (!msg) return null;
  const loc = Array.isArray(item.loc) ? item.loc : [];
  // El primer elemento de `loc` es el origen ("body", "query"): no aporta al
  // cajero. El resto es la ruta del campo que hay que corregir.
  const path = loc
    .slice(1)
    .filter((part) => part !== null && part !== undefined && part !== "")
    .join(".");
  return path ? `${path}: ${msg}` : msg;
}

function fromValue(value: unknown, depth: number): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    if (isHtml(text)) return null;
    return text;
  }

  if (typeof value === "number" || typeof value === "boolean") return String(value);

  if (depth >= MAX_DEPTH) return null;

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => fromValue(item, depth + 1))
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join("; ") : null;
  }

  if (typeof value === "object") {
    const shaped = value as Record<string, unknown>;

    const validation = pydanticItem(shaped);
    if (validation) return validation;

    for (const key of MESSAGE_KEYS) {
      if (!(key in shaped)) continue;
      const nested = fromValue(shaped[key], depth + 1);
      if (nested) return nested;
    }

    for (const key of NESTED_KEYS) {
      if (!(key in shaped)) continue;
      const nested = fromValue(shaped[key], depth + 1);
      if (nested) return nested;
    }

    // Ultimo recurso: el cuerpo crudo, para no volver a mostrar un mensaje
    // generico cuando el backend eligio un nombre de campo que no conocemos.
    try {
      const json = JSON.stringify(shaped);
      return json && json !== "{}" ? json : null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Motivo legible de un cuerpo de error HTTP (ya parseado), o `null` cuando el
 * cuerpo no trae nada que sirva.
 */
export function describeErrorBody(body: unknown): string | null {
  return fromValue(body, 0);
}

/**
 * Motivo legible de un error de axios/fetch: mira primero el cuerpo de la
 * respuesta, despues el `message` del error y, si no hay nada, el fallback.
 *
 * El `message` del error se usa como ultimo recurso porque axios ahi pone
 * `Request failed with status code 400`; sirve para saber que fallo, no por que.
 */
export function describeApiError(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const shaped = error as {
      response?: { data?: unknown; statusText?: unknown };
      body?: unknown;
      data?: unknown;
      message?: unknown;
      status?: unknown;
    };

    const fromResponse = describeErrorBody(shaped.response?.data);
    if (fromResponse) return fromResponse;

    const fromBody = describeErrorBody(shaped.body);
    if (fromBody) return fromBody;

    // Cuerpo ya extraido por un cliente intermedio (proxies propios).
    if (shaped.data !== undefined && shaped.data !== error) {
      const fromData = describeErrorBody(shaped.data);
      if (fromData) return fromData;
    }

    if (typeof shaped.message === "string" && shaped.message.trim()) {
      return shaped.message.trim();
    }
  } else if (typeof error === "string" && error.trim()) {
    return error.trim();
  }

  return fallback;
}
