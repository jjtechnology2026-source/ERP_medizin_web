import api from "@/modules/core/api/client";
import type { ZReportDayEntry } from "@/modules/cash-register/lib/z-report-day-guard";
import type {
  ZReportResult,
  ZReportResponse,
  ZReportData,
  ZReportCompany,
  ZReportConsecutiveControl,
  ZReportSummary,
  ZReportOtherDayCancellations,
  ZReportCashRegister,
  ZReportAmount,
  ZReportSession,
  ZReportListItem,
  ZReportListResult,
  CreateZReportDto,
  CreateZReportResult,
  CreatedZReport,
  ZReportDocRange,
  ZReportMaquina,
  ZReportSistema,
  ZReportDiferencia,
} from "@/modules/cash-register/types/fiscal-z-report.types";

function readString(val: unknown): string {
  if (val == null) return "";
  return String(val).trim();
}

/**
 * Bloque del libro de ventas de un cierre sin bloque fiscal: `{ base, iva, exento }`.
 * Ausente (o `null`) en un Z fiscal y en los cierres viejos.
 */
function parseLibroVentas(raw: unknown): { base: number; iva: number; exento: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  return {
    base: readDouble(m["base"]),
    iva: readDouble(m["iva"]),
    exento: readDouble(m["exento"]),
  };
}

function readDouble(val: unknown): number {
  if (typeof val === "number") return val;
  const parsed = parseFloat(String(val ?? ""));
  return isNaN(parsed) ? 0 : parsed;
}

function readInt(val: unknown): number {
  if (typeof val === "number") return Math.floor(val);
  const parsed = parseInt(String(val ?? ""), 10);
  return isNaN(parsed) ? 0 : parsed;
}

function readNullableDouble(val: unknown): number | null {
  if (val == null || val === "null") return null;
  const parsed = typeof val === "number" ? val : parseFloat(String(val));
  return Number.isFinite(parsed) ? parsed : null;
}

function readNullableInt(val: unknown): number | null {
  if (val == null || val === "null") return null;
  const parsed = typeof val === "number" ? Math.trunc(val) : parseInt(String(val), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function readBool(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  const s = String(val ?? "").toLowerCase().trim();
  return s === "true" || s === "1" || s === "si";
}

function readNullableString(val: unknown): string | null {
  const s = readString(val);
  if (!s || s === "null") return null;
  return s;
}

function readMap(val: unknown): Record<string, unknown> | null {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function readStringList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((v) => readString(v)).filter(Boolean);
}

function readSessions(val: unknown): ZReportSession[] {
  if (!Array.isArray(val)) return [];
  return val.map((item) => {
    const m = readMap(item) || {};
    return {
      id: readNullableString(m["id"]),
      cajaId: readString(m["caja_id"]),
      usuarioAperturaId: readString(m["usuario_apertura_id"]),
      usuarioCierreId: readNullableString(m["usuario_cierre_id"]),
      fechaApertura: readString(m["fecha_apertura"]),
      fechaCierre: readNullableString(m["fecha_cierre"]),
      montoAperturaVes: readDouble(m["monto_apertura_ves"]),
      montoAperturaUsd: readDouble(m["monto_apertura_usd"]),
      montoCierreFisicoVes: readDouble(m["monto_cierre_fisico_ves"]),
      montoCierreFisicoUsd: readDouble(m["monto_cierre_fisico_usd"]),
      totalVentasVes: readDouble(m["total_ventas_ves"]),
      totalVentasUsd: readDouble(m["total_ventas_usd"]),
      totalGastosVes: readDouble(m["total_gastos_ves"]),
      totalGastosUsd: readDouble(m["total_gastos_usd"]),
      diferenciaVes: readDouble(m["diferencia_ves"]),
      diferenciaUsd: readDouble(m["diferencia_usd"]),
      estado: readString(m["estado"]),
      estadoApertura: readString(m["estado_apertura"]),
      usuarioAprobacionAperturaId: readNullableString(m["usuario_aprobacion_apertura_id"]),
      fechaAprobacionApertura: readNullableString(m["fecha_aprobacion_apertura"]),
      estadoCierre: readNullableString(m["estado_cierre"]),
      usuarioAprobacionCierreId: readNullableString(m["usuario_aprobacion_cierre_id"]),
      fechaAprobacionCierre: readNullableString(m["fecha_aprobacion_cierre"]),
      observacionesCierre: readNullableString(m["observaciones_cierre"]),
    } as ZReportSession;
  }).filter(Boolean);
}

function parseAmount(val: unknown): ZReportAmount | null {
  const m = readMap(val);
  if (!m) return null;
  return { ves: readDouble(m["ves"]), usd: readDouble(m["usd"]) };
}

function parseCashRegister(val: unknown): ZReportCashRegister | null {
  const m = readMap(val);
  if (!m) return null;
  return {
    id: readNullableString(m["id"]),
    codigo: readString(m["codigo"]),
    nombre: readString(m["nombre"]),
    montoBaseVes: readDouble(m["monto_base_ves"]),
    montoBaseUsd: readDouble(m["monto_base_usd"]),
    ubicacion: readNullableString(m["ubicacion"]),
    estado: readString(m["estado"]),
    createdAt: readString(m["created_at"]),
  };
}

function parseReportData(json: Record<string, unknown>): ZReportData {
  const reporteZJson = readMap(json["ReporteZ"]) || readMap(json["Reportez"]) || readMap(json["reportez"]) || {};

  return {
    empresa: (() => {
      const m = readMap(json["empresa"]);
      if (!m) return null;
      return {
        razonSocial: readString(m["razonsocial"]),
        rif: readString(m["rif"]),
        direccion: readString(m["direccion"]),
        telefono: readString(m["telefono"]),
        email: readString(m["email"]),
      } as ZReportCompany;
    })(),
    fechaReporte: readString(json["Fecha_Reporte"]),
    controlConsecutivos: (() => {
      const m = readMap(json["control_consecutivos"]);
      if (!m) return null;
      return {
        documentoInicial: readString(m["documento_inicial"]),
        documentoFinal: readString(m["documento_final"]),
        totalDocumentos: readInt(m["total_documentos"]),
        documentosEsperados: readInt(m["documentos_esperados"]),
        secuenciaCompleta: readBool(m["secuencia_completa"]),
        numerosFaltantes: readStringList(m["numeros_faltantes"]),
        alertaConsecutivos: readBool(m["alerta_consecutivos"]),
        mensajeAlerta: readString(m["mensaje_alerta"]),
      } as ZReportConsecutiveControl;
    })(),
    reporteZ: Object.keys(reporteZJson).length > 0 ? {
      nroControlInicial: readString(reporteZJson["NroControl_Inicial"]),
      nroControlFinal: readString(reporteZJson["NroControl_Final"]),
      totalFacturas: readInt(reporteZJson["total_facturas"]),
      ventaBase: readString(reporteZJson["venta_base"]),
      ventaIva: readString(reporteZJson["venta_iva"]),
      totalVenta: readString(reporteZJson["total_venta"]),
      devolBase: readString(reporteZJson["devol_base"]),
      devolIva: readString(reporteZJson["devol_iva"]),
      totalDevol: readString(reporteZJson["total_devol"]),
      totalIgtf: readString(reporteZJson["total_igtf"]),
      totalZ: readString(reporteZJson["Total_z"] || reporteZJson["total_z"]),
      total: readString(reporteZJson["Total"] || reporteZJson["total"]),
      difZ: readString(reporteZJson["dif_z"]),
    } as ZReportSummary : null,
    anulacionesOtrosDias: (() => {
      const m = readMap(json["anulaciones_otros_dias"]);
      if (!m) return null;
      return {
        base: readString(m["base"]),
        iva: readString(m["iva"]),
        total: readString(m["total"]),
        cantidad: readInt(m["cantidad"]),
      } as ZReportOtherDayCancellations;
    })(),
    sucursal: readString(json["sucursal"]),
    fecha: readString(json["fecha"]),
    caja: parseCashRegister(json["caja"]),
    fondoInicial: parseAmount(json["fondo_inicial"]),
    fondoFinal: parseAmount(json["fondo_final"]),
    totalVentas: parseAmount(json["total_ventas"]),
    totalGastos: parseAmount(json["total_gastos"]),
    totalRetirado: parseAmount(json["total_retirado"]),
    diferenciaAcumulada: parseAmount(json["diferencia_acumulada"]),
    cantidadTurnos: readInt(json["cantidad_turnos"]),
    detalleSesiones: readSessions(json["detalle_sesiones"]),
  };
}

function parseDocRange(val: unknown): ZReportDocRange | null {
  const m = readMap(val);
  if (!m) return null;
  return {
    count: readInt(m["count"]),
    total: m["total"] != null ? readDouble(m["total"]) : null,
    docFrom: readString(m["doc_from"] ?? m["docFrom"]),
    docTo: readString(m["doc_to"] ?? m["docTo"]),
    anuladasCount:
      m["anuladas_count"] != null || m["anuladasCount"] != null
        ? readInt(m["anuladas_count"] ?? m["anuladasCount"])
        : null,
    anuladasTotal:
      m["anuladas_total"] != null || m["anuladasTotal"] != null
        ? readDouble(m["anuladas_total"] ?? m["anuladasTotal"])
        : null,
  };
}

function parseCreatedZReport(raw: unknown): CreatedZReport | null {
  const root = readMap(raw);
  if (!root) return null;
  const m = readMap(root["data"]) || root;
  const withholdings = m["tax_withholdings"] ?? m["taxWithholdings"];
  const withholdingsCount = Array.isArray(withholdings)
    ? withholdings.length
    : withholdings != null
      ? readInt(withholdings)
      : null;

  return {
    id: readString(m["id"]),
    pharmacyId: readString(m["pharmacy_id"] ?? m["pharmacyId"] ?? m["id_farmacia"]),
    zNumber: readInt(m["z_number"] ?? m["zNumber"]),
    fiscalSerial: readString(m["fiscal_serial"] ?? m["fiscalSerial"]),
    fiscalDate: readString(m["fiscal_date"] ?? m["fiscalDate"]),
    totalSales: m["total_sales"] != null || m["totalSales"] != null
      ? readDouble(m["total_sales"] ?? m["totalSales"])
      : null,
    taxedSales: m["taxed_sales"] != null || m["taxedSales"] != null
      ? readDouble(m["taxed_sales"] ?? m["taxedSales"])
      : null,
    exemptSales: m["exempt_sales"] != null || m["exemptSales"] != null
      ? readDouble(m["exempt_sales"] ?? m["exemptSales"])
      : null,
    taxpayers: m["taxpayers"] != null ? readInt(m["taxpayers"]) : null,
    nonTaxpayers: m["non_taxpayers"] != null || m["nonTaxpayers"] != null
      ? readInt(m["non_taxpayers"] ?? m["nonTaxpayers"])
      : null,
    invoices: parseDocRange(m["invoices"]),
    creditNotes: parseDocRange(m["credit_notes"] ?? m["creditNotes"]),
    debitNotes: parseDocRange(m["debit_notes"] ?? m["debitNotes"]),
    nonFiscalSales: parseDocRange(m["non_fiscal_sales"] ?? m["nonFiscalSales"]),
    libroVentas: parseLibroVentas(m["libro_ventas"] ?? m["libroVentas"]),
    taxWithholdingsCount: withholdingsCount,
    libroEstado: parseLibroEstado(m["libro_estado"] ?? m["libroEstado"]),
    maquina: parseMaquina(m["maquina"]),
    sistema: parseSistema(m["sistema"]),
    diferencia: parseDiferencia(m["diferencia"]),
    raw: m,
  };
}

/**
 * `maquina`, `sistema` y `diferencia` viajan como bloques anidados. Se parsean a
 * campos con nombre para que la pantalla no dependa del snake_case del backend.
 */
/**
 * Estado del libro del cierre. Se acepta lo que manda el backend (`Completo`,
 * `Pendiente`, `NoAplica`) y nada más: un valor raro no se interpreta como completo.
 */
function parseLibroEstado(raw: unknown): "Completo" | "Pendiente" | "NoAplica" | null {
  if (typeof raw !== "string") return null;
  const valor = raw.trim().toLowerCase();
  if (valor === "completo") return "Completo";
  if (valor === "pendiente") return "Pendiente";
  if (valor === "noaplica") return "NoAplica";
  return null;
}

function parseMaquina(raw: unknown): ZReportMaquina | null {
  const m = readMap(raw);
  if (!m) return null;
  return {
    total: readNullableDouble(m["total"]),
    exento: readNullableDouble(m["exento"]),
    base: readNullableDouble(m["base"]),
    iva: readNullableDouble(m["iva"]),
    docFrom: readNullableString(m["doc_from"] ?? m["docFrom"]),
    docTo: readNullableString(m["doc_to"] ?? m["docTo"]),
  };
}

function parseSistema(raw: unknown): ZReportSistema | null {
  const m = readMap(raw);
  if (!m) return null;
  return {
    facturas: readNullableInt(m["facturas"]),
    total: readNullableDouble(m["total"]),
    exento: readNullableDouble(m["exento"]),
    base: readNullableDouble(m["base"]),
    iva: readNullableDouble(m["iva"]),
  };
}

function parseDiferencia(raw: unknown): ZReportDiferencia | null {
  const m = readMap(raw);
  if (!m) return null;
  return {
    total: readNullableDouble(m["total"]),
    iva: readNullableDouble(m["iva"]),
    documentosEsperados: readNullableInt(
      m["documentos_esperados"] ?? m["documentosEsperados"],
    ),
    documentosSistema: readNullableInt(m["documentos_sistema"] ?? m["documentosSistema"]),
  };
}

function extractErrorMessage(rawData: unknown, fallback: string): { message: string; details: string | null } {
  let message = fallback;
  if (typeof rawData === "string") {
    const trimmed = rawData.trim();
    const match = trimmed.match(/Internal\(["']([^"']+)["']\)/);
    if (match) message = match[1];
    else if (trimmed) message = trimmed;
  } else if (rawData && typeof rawData === "object") {
    const obj = rawData as Record<string, unknown>;
    message = String(obj.message || obj.error || message);
  }
  const details = rawData == null
    ? null
    : typeof rawData === "string"
      ? rawData
      : JSON.stringify(rawData);
  return { message, details };
}

/**
 * Bloque «sin comprobante fiscal» del listado.
 *
 * El listado publica la forma plana (`non_fiscal_sales_count`/`non_fiscal_sales_total`)
 * y el alta publica el bloque anidado. Se aceptan las dos, y gana la que sirve: el
 * bloque anidado es el mismo que publica el alta (trae el rango y las anulaciones)
 * y se usa cuando declaró su total. La forma plana solo se acepta COMPLETA: un
 * conteo sin total armaría un bloque que subestima el día en silencio (el total
 * caería en cero), y es peor no informarlo.
 *
 * Sin ninguna de las dos no se inventa un bloque: el historial muestra el total
 * fiscal de siempre, que es el único dato que hay.
 */
function parseNonFiscalSales(m: Record<string, unknown>): ZReportDocRange | null {
  const bloque = parseDocRange(m["non_fiscal_sales"] ?? m["nonFiscalSales"]);
  if (bloque && (bloque.total != null || bloque.count === 0)) return bloque;
  if (m["non_fiscal_sales_count"] != null && m["non_fiscal_sales_total"] != null) {
    return {
      count: readInt(m["non_fiscal_sales_count"]),
      total: readDouble(m["non_fiscal_sales_total"]),
      docFrom: "",
      docTo: "",
    };
  }
  return bloque;
}

function parsePresentZReportFull(raw: unknown): CreatedZReport | null {
  const m = readMap(raw);
  if (!m) return null;
  return {
    id: readString(m["id"]),
    pharmacyId: readString(m["pharmacy_id"]),
    libroEstado: parseLibroEstado(m["libro_estado"] ?? m["libroEstado"]),
    zNumber: readInt(m["z_number"]),
    fiscalSerial: readString(m["fiscal_serial"]),
    fiscalDate: readString(m["fiscal_date"]),
    totalSales: m["total_sales"] != null ? readDouble(m["total_sales"]) : null,
    taxedSales: m["taxed_sales"] != null ? readDouble(m["taxed_sales"]) : null,
    exemptSales: m["exempt_sales"] != null ? readDouble(m["exempt_sales"]) : null,
    taxpayers: null,
    nonTaxpayers: null,
    invoices: (m["invoices_count"] != null)
      ? {
          count: readInt(m["invoices_count"]),
          total: null,
          docFrom: readString(m["invoices_doc_from"]),
          docTo: readString(m["invoices_doc_to"]),
        }
      : null,
    creditNotes: (m["credit_notes_count"] != null)
      ? {
          count: readInt(m["credit_notes_count"]),
          total: m["credit_notes_total"] != null ? readDouble(m["credit_notes_total"]) : null,
          docFrom: "",
          docTo: "",
        }
      : null,
    debitNotes: (m["debit_notes_count"] != null)
      ? {
          count: readInt(m["debit_notes_count"]),
          total: m["debit_notes_total"] != null ? readDouble(m["debit_notes_total"]) : null,
          docFrom: "",
          docTo: "",
        }
      : null,
    taxWithholdingsCount: m["tax_withholdings_count"] != null ? readInt(m["tax_withholdings_count"]) : null,
    // El present del listado es plano y no publica los bloques anidados: si algún día
    // muestra diferencias, se parsean acá igual que en el cierre.
    maquina: null,
    sistema: null,
    diferencia: null,
    // El listado puede traer el bloque anidado o la forma plana: `parseNonFiscalSales`
    // prefiere el bloque (el mismo que publica el alta) y conserva la forma plana
    // mientras el backend companion no publique el bloque.
    nonFiscalSales: parseNonFiscalSales(m),
    raw: m,
  };
}

/**
 * Cuerpo de la captura del Z que la máquina acaba de imprimir.
 *
 * No es un cierre: es la lectura de la máquina. El `service_fiscal` corre en el
 * localhost del POS, así que el backend no puede pedírsela; la caja la sube al
 * imprimir y el cierre posterior la reusa por farmacia y fecha.
 */
export interface CapturaZMaquinaDto {
  /** Fecha fiscal del cierre al que pertenece la lectura (`YYYY-MM-DD`). */
  fiscal_date: string;
  z_number_maquina?: number;
  fiscal_serial?: string;
  sesion_caja_id?: string;
  maquina: NonNullable<CreateZReportDto["maquina"]>;
}

export const fiscalZReportService = {
  async getZReport(
    pharmacyId: string,
    reportId: string
  ): Promise<CreateZReportResult> {
    try {
      const response = await api.get(
        `/admin/Facturacion/reporte_z/${encodeURIComponent(reportId.trim())}`
      );
      const report = parsePresentZReportFull(response.data);
      return {
        success: !!report,
        statusCode: response.status,
        message: report ? "OK" : "No se encontró el reporte Z",
        report,
        details: null,
      };
    } catch (e: any) {
      const { message, details } = extractErrorMessage(
        e.response?.data,
        e.message || "No se pudo obtener el reporte Z"
      );
      return {
        success: false,
        statusCode: e.response?.status || 0,
        message,
        report: null,
        details,
      };
    }
  },


  /**
   * Alta de reporte Z: POST /admin/farmacias/{id}/z-reports
   * El body solo envía datos de la impresora fiscal; el backend agrega ventas/notas/etc.
   */
  /**
   * Sube al backend la lectura del Z que la máquina acaba de imprimir.
   *
   * Se llama al imprimir, no al cerrar: así el cierre reusa la lectura aunque se
   * registre desde otra terminal o al día siguiente, en vez de depender del
   * `localStorage` de este navegador.
   *
   * No bloquea nada: si falla, el papel ya salió y el cierre se registra con lo
   * que tenga — y el backend responde `maquina_presente: false` para que se sepa.
   */
  async guardarCapturaZMaquina(
    pharmacyId: string,
    payload: CapturaZMaquinaDto
  ): Promise<{ success: boolean; message: string }> {
    try {
      const response = await api.post(
        `/admin/farmacias/${encodeURIComponent(pharmacyId.trim())}/z-reports/captura-maquina`,
        payload
      );
      return {
        success: response.status >= 200 && response.status < 300,
        message: "Lectura del Z guardada",
      };
    } catch (e: any) {
      const { message } = extractErrorMessage(
        e.response?.data,
        e.message || "No se pudo guardar la lectura del Z"
      );
      return { success: false, message };
    }
  },

  async createZReport(
    pharmacyId: string,
    payload: CreateZReportDto
  ): Promise<CreateZReportResult> {
    try {
      const response = await api.post(
        `/admin/farmacias/${encodeURIComponent(pharmacyId.trim())}/z-reports`,
        payload
      );

      const report = parseCreatedZReport(response.data);
      return {
        // El backend dice si el cierre quedó con la lectura de la máquina; el POS lo
        // avisa en la pantalla del resultado.
        maquinaPresente:
          typeof response.data?.maquina_presente === "boolean"
            ? response.data.maquina_presente
            : null,
        success: response.status >= 200 && response.status < 300 && !!report,
        statusCode: response.status,
        message: report
          ? "Reporte Z registrado correctamente"
          : "El servidor respondió sin datos del reporte Z",
        report,
        details: null,
      };
    } catch (e: any) {
      const status = e.response?.status || 0;
      const { message, details } = extractErrorMessage(
        e.response?.data,
        e.message || "No se pudo registrar el reporte Z"
      );
      return {
        success: false,
        statusCode: status,
        message,
        report: null,
        details,
      };
    }
  },

  /**
   * Busca un Z ya registrado por fecha fiscal + Nº Z.
   *
   * Reconciliacion del fallback "No Fiscal": una escritura puede completarse y
   * perderse la respuesta (timeout de red). Antes de declarar que el Z no quedo
   * registrado se pregunta por el documento, para no pedir un reintento que
   * choque por solapamiento ni dejar un cierre fuera del libro.
   */
  async findZReport(
    pharmacyId: string,
    params: { fiscalDate: string; zNumber: number },
  ): Promise<CreatedZReport | null> {
    try {
      const response = await api.get(
        `/admin/farmacias/${encodeURIComponent(pharmacyId.trim())}/z-reports`,
        {
          params: {
            fecha_desde: params.fiscalDate.trim(),
            fecha_hasta: params.fiscalDate.trim(),
            page: 1,
            page_size: 50,
          },
        },
      );
      const body = readMap(response.data);
      const reportes = body?.["reportes"];
      if (!Array.isArray(reportes)) return null;
      const found = reportes.find(
        (item) =>
          readInt(readMap(item)?.["z_number"] ?? readMap(item)?.["zNumber"]) ===
          Number(params.zNumber),
      );
      return found ? parseCreatedZReport(found) : null;
    } catch {
      // Sin respuesta del listado no se puede afirmar nada: se devuelve null y
      // el llamador trata el caso como "no registrado" (falla segura).
      return null;
    }
  },

  /**
   * Reportes Z de un dia fiscal concreto, con su serial.
   *
   * Lo usa el aviso de "ya se emitio un Z hoy en esta maquina": a diferencia
   * del historial legacy, este listado si trae `fiscal_serial`, que es lo que
   * permite distinguir una maquina fiscal de otra dentro de la misma farmacia.
   * `ok: false` significa que no se pudo consultar (red o respuesta sin
   * listado): el llamador lo trata como "no verificado", nunca como "no hay".
   */
  async listZReportsByDate(
    pharmacyId: string,
    fiscalDate: string,
  ): Promise<{ ok: boolean; reports: ZReportDayEntry[] }> {
    const day = fiscalDate.trim();
    if (!pharmacyId.trim() || !day) return { ok: false, reports: [] };
    try {
      const response = await api.get(
        `/admin/farmacias/${encodeURIComponent(pharmacyId.trim())}/z-reports`,
        {
          params: {
            fecha_desde: day,
            fecha_hasta: day,
            page: 1,
            page_size: 50,
          },
        },
      );
      const body = readMap(response.data);
      const reportes = body?.["reportes"];
      if (!Array.isArray(reportes)) return { ok: false, reports: [] };

      const reports: ZReportDayEntry[] = reportes
        .map((item) => parseCreatedZReport(item))
        .filter((report): report is CreatedZReport => !!report)
        .map((report) => ({
          zNumber: report.zNumber,
          fiscalSerial: report.fiscalSerial,
          fiscalDate: report.fiscalDate,
        }));

      return { ok: true, reports };
    } catch {
      return { ok: false, reports: [] };
    }
  },

  async fetchZReport(params: {
    date: string;
    idPharmacy: string;
    rif: string;
    entidad?: string;
    sucursa?: string;
  }): Promise<ZReportResult> {
    try {
      const queryParams: Record<string, string> = {
        fecha: params.date,
        rif: params.rif.trim(),
        id_pharmacy: params.idPharmacy.trim(),
        entidad: params.entidad || "SMART",
      };
      if (params.sucursa?.trim()) {
        queryParams["sucursa"] = params.sucursa.trim();
      }

      const response = await api.get("/admin/Facturacion/reporte_z", {
        params: queryParams,
      });

      const rawData = response.data;
      const normalized = (rawData && typeof rawData === "object" && !Array.isArray(rawData))
        ? (rawData as Record<string, unknown>)
        : {};

      const dataJson = readMap(normalized["data"]) || {};
      const fallbackData = Object.keys(dataJson).length > 0 ? dataJson : normalized;

      const reportData = Object.keys(fallbackData).length > 0
        ? parseReportData(fallbackData as Record<string, unknown>)
        : null;

      const report: ZReportResponse | null = reportData ? { data: reportData } : null;

      return {
        success: true,
        statusCode: response.status,
        message: "Reporte Z generado correctamente",
        report,
        rawPayloadJson: JSON.stringify(rawData),
        details: null,
      };
    } catch (e: any) {
      const status = e.response?.status || 0;
      const rawData = e.response?.data;

      let message = e.message || "No se pudo generar el reporte Z";

      if (typeof rawData === "string") {
        const trimmed = rawData.trim();
        const match = trimmed.match(/Internal\(["']([^"']+)["']\)/);
        if (match) {
          message = match[1];
        } else if (trimmed) {
          message = trimmed;
        }
      } else if (rawData && typeof rawData === "object") {
        message = rawData.message || rawData.error || message;
      }

      let details: string | null = null;
      if (rawData != null) {
        details = typeof rawData === "string" ? rawData : JSON.stringify(rawData);
      }

      return {
        success: false,
        statusCode: status,
        message,
        report: null,
        rawPayloadJson: null,
        details,
      };
    }
  },

  async fetchZReportList(params: {
    idPharmacy: string;
    fechaDesde?: string;
    fechaHasta?: string;
  }): Promise<ZReportListResult> {
    try {
      const queryParams: Record<string, string> = {
        id_pharmacy: params.idPharmacy.trim(),
      };
      if (params.fechaDesde?.trim()) queryParams["fecha_desde"] = params.fechaDesde.trim();
      if (params.fechaHasta?.trim()) queryParams["fecha_hasta"] = params.fechaHasta.trim();

      const response = await api.get("/admin/Facturacion/reportes_z", {
        params: queryParams,
      });

      const data = Array.isArray(response.data) ? response.data : [];
      const reports: ZReportListItem[] = data.map((item: any) => ({
        id: item.id || "",
        pharmacyId: item.pharmacy_id || item.pharmacyId || "",
        fiscalDate: item.fiscal_date || item.fiscalDate || "",
        zNumber: item.z_number ?? item.zNumber ?? null,
        totalSales: item.total_sales ?? item.totalSales ?? null,
        invoiceCount: item.invoice_count ?? item.invoiceCount ?? null,
        sucursal: item.sucursal ?? null,
      }));

      return { success: true, statusCode: response.status, message: "OK", reports };
    } catch (e: any) {
      return {
        success: false,
        statusCode: e.response?.status || 0,
        message: e.message || "No se pudo obtener el listado de reportes Z",
        reports: [],
      };
    }
  },
};
