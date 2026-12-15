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

export interface SubmitOrderResult {
  facturacion: SubmitOrderFacturacion;
  ordenId: string;
  /** La venta quedo guardada local y se sincroniza al volver la red (S2/S25). */
  offline: boolean;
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

/** Traduce el cuerpo (array u objeto) del alta de venta a la forma del POS. */
export function parseSubmitOrderResponse(data: unknown): SubmitOrderResult {
  const result = Array.isArray(data) ? data[0] : data;
  const record = esRegistro(result) ? result : {};
  const facCrudo = record.facturacion;
  const fac = esRegistro(facCrudo) ? facCrudo : {};
  const resp = esRegistro(fac.resp) ? fac.resp : {};
  const offline = record.offline === true;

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
  };
}
