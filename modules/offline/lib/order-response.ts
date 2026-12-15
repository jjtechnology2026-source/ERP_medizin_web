// Parseo de la respuesta de alta de venta del POS (S25/A5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El backend online responde la orden con `id` (o `idOrder`) y su bloque
// `facturacion`. El sidecar offline responde 201 con `offline: true` y `orderId`
// (y ademas `id`, con la misma forma que el online). El POS tiene que leer las dos
// como una venta registrada: confundir la local con un fallo hacia que el cajero
// viera "No hubo respuesta del servidor" para una venta YA guardada e intentara
// cobrarla otra vez.

export interface SubmitOrderFacturacion {
  success: boolean;
  numeroControl: string | null;
  urlPdf: string | null;
  error: string | null;
}

export interface SubmitOrderWarning {
  code: string;
  productId?: string;
  name?: string;
  lote?: string;
  vencimiento?: string;
  message?: string;
}

export interface SubmitOrderResult {
  facturacion: SubmitOrderFacturacion;
  ordenId: string;
  /** La venta quedo guardada local y se sincroniza al volver la red (S2/S25). */
  offline: boolean;
  /** E6: la venta se registro con lote vencido (incidente sanitario). */
  sanitaryIncident: boolean;
  /** E6: avisos sanitarios que el POS debe mostrar al cajero. */
  warnings: SubmitOrderWarning[];
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function texto(valor: unknown): string | null {
  if (typeof valor !== "number" && typeof valor !== "string") {
    return null;
  }

  const limpio = String(valor).trim();

  return limpio === "" ? null : limpio;
}

function parseWarning(raw: unknown): SubmitOrderWarning | null {
  if (!esRegistro(raw)) {
    return null;
  }

  const code = texto(raw.code);

  if (code === null) {
    return null;
  }

  const warning: SubmitOrderWarning = { code };

  for (const campo of ["productId", "name", "lote", "vencimiento", "message"] as const) {
    const valor = texto(raw[campo]);

    if (valor !== null) {
      warning[campo] = valor;
    }
  }

  return warning;
}

/** Traduce el cuerpo (array u objeto) del alta de venta a la forma del POS. */
export function parseSubmitOrderResponse(data: unknown): SubmitOrderResult {
  const result = Array.isArray(data) ? data[0] : data;
  const record = esRegistro(result) ? result : {};
  const facCrudo = record.facturacion;
  const fac = esRegistro(facCrudo) ? facCrudo : {};
  const resp = esRegistro(fac.resp) ? fac.resp : {};
  const offline = record.offline === true;
  const sanitaryIncident = record.sanitaryIncident === true;
  const warnings = Array.isArray(record.warnings)
    ? record.warnings
        .map(parseWarning)
        .filter((warning): warning is SubmitOrderWarning => warning !== null)
    : [];

  const numeroControl =
    texto(fac.numeroControl) ?? texto(fac.numero_control) ?? texto(resp.numerocontrol);
  const urlPdf = texto(resp.urlpdf) ?? texto(resp.url_pdf);
  const error = typeof fac.error === "string" ? fac.error : null;
  const successCrudo = fac.success;
  const success = typeof successCrudo === "boolean" ? successCrudo : false;

  const ordenId = offline
    ? texto(record.orderId) ?? texto(record.id) ?? texto(record.idOrder) ?? ""
    : texto(record.id) ?? texto(record.idOrder) ?? "";

  return {
    facturacion: {
      success,
      numeroControl,
      urlPdf,
      error,
    },
    ordenId,
    offline,
    sanitaryIncident,
    warnings,
  };
}

/**
 * E6: texto explicito para el cajero cuando la venta guardada local lleva un
 * incidente sanitario. Nombra producto y lote; sin incidente devuelve `null`
 * para no cambiar el aviso normal de venta guardada.
 */
export function sanitaryWarningMessage(result: {
  sanitaryIncident?: boolean;
  warnings?: readonly SubmitOrderWarning[];
}): string | null {
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];

  if (result.sanitaryIncident !== true && warnings.length === 0) {
    return null;
  }

  if (warnings.length === 0) {
    return "AVISO SANITARIO: la venta quedó registrada como incidente sanitario.";
  }

  const detalle = warnings.map((warning) => {
    const producto = warning.name ?? warning.productId;

    if (producto !== undefined && producto !== "") {
      const lote = warning.lote === undefined || warning.lote === "" ? "sin lote" : `lote ${warning.lote}`;
      const vence = warning.vencimiento ? `, vence ${warning.vencimiento}` : "";
      return `${producto} (${lote}${vence})`;
    }

    const mensaje = warning.message?.trim();
    return mensaje !== undefined && mensaje !== "" ? mensaje : warning.code;
  });

  return `AVISO SANITARIO: se vendió un lote vencido — ${detalle.join("; ")}. La venta quedó registrada como incidente sanitario.`;
}
