// Login del POS de escritorio sin internet (casos A1 y A2 de
// `odd/tasks/pos-offline-desktop.md`).
//
// A1 — primer arranque sin internet, nunca hubo login: el login NO puede mostrar
// el error crudo de axios. El build de escritorio muestra un bloqueo explicito
// que dice que se necesita internet para iniciar el turno y por que (productos,
// agente y permiso del turno se emiten al abrir caja). Sin internet no hay turno.
//
// A2 — se cae la red durante el login: error explicito y ninguna sesion a medias.
// Un error de credenciales del backend conserva el mensaje que mando el servidor.
//
// S9/G1 — en la web (capacidad offline apagada) no existe pantalla bloqueante de
// escritorio: el login sigue mostrando su error de conexion de siempre.
//
// Modulo PURO: clasifica el fallo del login y devuelve texto y codigo. No toca
// red, base ni sesion.

/** Codigo del bloqueo de escritorio cuando falta internet para iniciar turno. */
export const LOGIN_NEEDS_INTERNET_CODE = "LOGIN_NEEDS_INTERNET";

/** Titulo de la pantalla bloqueante (A1). */
export const LOGIN_NEEDS_INTERNET_TITLE = "Se necesita internet para iniciar el turno";

/** Por que hace falta internet al iniciar el turno (A1, S3). */
export const LOGIN_NEEDS_INTERNET_REASON =
  "Al abrir caja el POS descarga los productos y el agente y emite el permiso firmado del turno; sin conexión no se puede abrir la caja ni vender. Lo que ya estaba guardado en esta terminal no se pierde.";

export interface LoginBlock {
  code: typeof LOGIN_NEEDS_INTERNET_CODE;
  title: string;
  message: string;
}

export interface LoginFailureOutcome {
  /** `needs-internet`: bloqueo de escritorio (A1). `explicit-error`: error normal. */
  kind: "needs-internet" | "explicit-error";
  code: string;
  /** Texto exacto que la pantalla de login muestra. */
  message: string;
  /** Presente solo en el bloqueo de escritorio; `null` en la web y en errores del backend. */
  block: LoginBlock | null;
}

const NETWORK_CODES: readonly string[] = [
  "ERR_NETWORK",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_INTERNET_DISCONNECTED",
];

const NETWORK_MESSAGE =
  /network error|failed to fetch|fetch failed|tiempo de espera agotado|timeout|getaddrinfo|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET|apierror/i;

/** Codigo con el que el sidecar (y el backend) avisa que falta internet. */
const NEEDS_INTERNET_CODE = "NEEDS_INTERNET";

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

/** Textos del error y de su cuerpo que pueden delatar un fallo de transporte. */
function textosDeError(error: Record<string, unknown>): string[] {
  const textos: string[] = [];
  const response = esRegistro(error.response) ? error.response : null;
  const data = response === null ? null : response.data;

  if (typeof data === "string") {
    textos.push(data);
  } else if (esRegistro(data)) {
    for (const clave of ["message", "error", "detail"]) {
      const valor = data[clave];
      if (typeof valor === "string") textos.push(valor);
    }
  }

  if (typeof error.message === "string") {
    textos.push(error.message);
  }

  return textos;
}

/** `true` si el cuerpo de la respuesta trae el codigo explicito NEEDS_INTERNET. */
function respuestaDeclaraNeedsInternet(response: Record<string, unknown>): boolean {
  const data = response.data;

  return esRegistro(data) && data.code === NEEDS_INTERNET_CODE;
}

/**
 * `true` si el fallo es de transporte (no llego respuesta util del backend).
 *
 * Un error de axios con `response` es una respuesta REAL del backend (401, 400):
 * no es "sin internet" y su mensaje se propaga (A2, A9). La excepcion son las
 * respuestas con las que el sidecar (o el proxy web) traduce la caida de red: un
 * 5xx con el error crudo de axios en el cuerpo (getaddrinfo ENOTFOUND ...) o un
 * cuerpo con el codigo `NEEDS_INTERNET`.
 */
export function isNetworkFailure(error: unknown): boolean {
  if (!esRegistro(error)) {
    return typeof error === "string" && NETWORK_MESSAGE.test(error);
  }

  if (esRegistro(error.response)) {
    if (respuestaDeclaraNeedsInternet(error.response)) {
      return true;
    }

    const status = error.response.status;

    return (
      typeof status === "number" &&
      status >= 500 &&
      textosDeError(error).some((texto) => NETWORK_MESSAGE.test(texto))
    );
  }

  const code = typeof error.code === "string" ? error.code : "";

  if (NETWORK_CODES.includes(code)) {
    return true;
  }

  if (error.isAxiosError === true && !esRegistro(error.response)) {
    return true;
  }

  const message = typeof error.message === "string" ? error.message : "";

  return NETWORK_MESSAGE.test(message);
}

/**
 * Traduce el fallo del login a lo que la pantalla tiene que mostrar.
 *
 * En escritorio (A1) un fallo de red se convierte en bloqueo explicito de
 * internet; en la web (S9/G1) sigue siendo el error de conexion de siempre. Los
 * errores de credenciales o de backend (A2) conservan su mensaje tal cual.
 */
export function classifyLoginFailure(
  error: unknown,
  options: { offlineEnabled: boolean },
): LoginFailureOutcome {
  if (isNetworkFailure(error)) {
    if (options.offlineEnabled === true) {
      const message = `${LOGIN_NEEDS_INTERNET_TITLE}. ${LOGIN_NEEDS_INTERNET_REASON}`;

      return {
        kind: "needs-internet",
        code: LOGIN_NEEDS_INTERNET_CODE,
        message,
        block: {
          code: LOGIN_NEEDS_INTERNET_CODE,
          title: LOGIN_NEEDS_INTERNET_TITLE,
          message,
        },
      };
    }

    return {
      kind: "explicit-error",
      code: "LOGIN_NETWORK_ERROR",
      message: "No se pudo conectar con el servidor: revisa tu conexión a internet e intenta de nuevo.",
      block: null,
    };
  }

  return {
    kind: "explicit-error",
    code: "LOGIN_FAILED",
    message: mensajeDelError(error),
    block: null,
  };
}

function mensajeDelError(error: unknown): string {
  if (esRegistro(error)) {
    const data = esRegistro(error.response) ? error.response.data : null;

    if (esRegistro(data)) {
      const delBackend = data.message ?? data.error;

      if (typeof delBackend === "string" && delBackend.trim() !== "") {
        return delBackend.trim();
      }
    } else if (typeof data === "string" && data.trim() !== "") {
      return data.trim();
    }

    if (typeof error.message === "string" && error.message.trim() !== "") {
      return error.message.trim();
    }
  }

  return "Credenciales incorrectas o error de servidor";
}
