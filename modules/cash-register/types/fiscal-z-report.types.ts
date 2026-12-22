import type { ZReportMaquinaDetalleCapturada } from "../lib/fiscal-fallback.ts";

export interface ZReportCompany {
  razonSocial: string;
  rif: string;
  direccion: string;
  telefono: string;
  email: string;
}

export interface ZReportConsecutiveControl {
  documentoInicial: string;
  documentoFinal: string;
  totalDocumentos: number;
  documentosEsperados: number;
  secuenciaCompleta: boolean;
  numerosFaltantes: string[];
  alertaConsecutivos: boolean;
  mensajeAlerta: string;
}

export interface ZReportSummary {
  nroControlInicial: string;
  nroControlFinal: string;
  totalFacturas: number;
  ventaBase: string;
  ventaIva: string;
  totalVenta: string;
  devolBase: string;
  devolIva: string;
  totalDevol: string;
  totalIgtf: string;
  totalZ: string;
  total: string;
  difZ: string;
}

export interface ZReportOtherDayCancellations {
  base: string;
  iva: string;
  total: string;
  cantidad: number;
}

export interface ZReportAmount {
  ves: number;
  usd: number;
}

export interface ZReportCashRegister {
  id: string | null;
  codigo: string;
  nombre: string;
  montoBaseVes: number;
  montoBaseUsd: number;
  ubicacion: string | null;
  estado: string;
  createdAt: string;
}

export interface ZReportSession {
  id: string | null;
  cajaId: string;
  usuarioAperturaId: string;
  usuarioCierreId: string | null;
  fechaApertura: string;
  fechaCierre: string | null;
  montoAperturaVes: number;
  montoAperturaUsd: number;
  montoCierreFisicoVes: number;
  montoCierreFisicoUsd: number;
  totalVentasVes: number;
  totalVentasUsd: number;
  totalGastosVes: number;
  totalGastosUsd: number;
  diferenciaVes: number;
  diferenciaUsd: number;
  estado: string;
  estadoApertura: string;
  usuarioAprobacionAperturaId: string | null;
  fechaAprobacionApertura: string | null;
  estadoCierre: string | null;
  usuarioAprobacionCierreId: string | null;
  fechaAprobacionCierre: string | null;
  observacionesCierre: string | null;
}

export interface ZReportData {
  empresa: ZReportCompany | null;
  fechaReporte: string;
  controlConsecutivos: ZReportConsecutiveControl | null;
  reporteZ: ZReportSummary | null;
  anulacionesOtrosDias: ZReportOtherDayCancellations | null;
  sucursal: string;
  fecha: string;
  caja: ZReportCashRegister | null;
  fondoInicial: ZReportAmount | null;
  fondoFinal: ZReportAmount | null;
  totalVentas: ZReportAmount | null;
  totalGastos: ZReportAmount | null;
  totalRetirado: ZReportAmount | null;
  diferenciaAcumulada: ZReportAmount | null;
  cantidadTurnos: number;
  detalleSesiones: ZReportSession[];
}

export interface ZReportResponse {
  data: ZReportData | null;
}

export interface ZReportResult {
  success: boolean;
  statusCode: number;
  message: string;
  report: ZReportResponse | null;
  rawPayloadJson: string | null;
  details: string | null;
}

export interface ZReportListItem {
  id: string;
  pharmacyId: string;
  fiscalDate: string;
  zNumber: number | null;
  totalSales: number | null;
  invoiceCount: number | null;
  sucursal: string | null;
}

export interface ZReportListResult {
  success: boolean;
  statusCode: number;
  message: string;
  reports: ZReportListItem[];
}

/** Body para POST /admin/farmacias/{id}/z-reports */
export interface CreateZReportDto {
  z_number?: number | null;
  fiscal_serial?: string | null;
  fiscal_date?: string;
  /**
   * De dónde salió este cierre. Sin este dato el backend deduce `libro` cuando no
   * hay identidad fiscal, pero no puede distinguir una máquina fiscal de la POS80:
   * eso lo sabe el canal que imprimió.
   */
  origen?: "libro" | "maquina_fiscal" | "pos80";
  /**
   * Caja que emite el cierre. Opcional: el backend usa la serie como fuente y esta
   * caja sólo para reclamar sus facturas sin serie.
   */
  sesion_caja_id?: string | null;
  invoices?: {
    count: number;
    doc_from: string;
    doc_to: string;
  } | null;
  /**
   * Lo que imprimió la máquina. Sin IGTF: en Medizin el IGTF es el que calcula el
   * sistema, así que `maquina.igtf` y `diferencia.igtf` no existen (B25.3).
   */
  maquina?: {
    total: number;
    exento: number;
    base: number;
    iva: number;
    doc_from?: string;
    doc_to?: string;
    /**
     * Lectura completa del ticket (S26). Va tal cual la devolvió el servicio fiscal:
     * alícuotas, notas de crédito y débito con sus contadores, y el Nº de Z y la fecha
     * que imprimió la máquina. Es lo que después alimenta el libro de ventas.
     */
    detalle?: Partial<ZReportMaquinaDetalleCapturada>;
  } | null;
}

export interface ZReportDocRange {
  count: number;
  total?: number | null;
  docFrom: string;
  docTo: string;
  /**
   * Documentos del rango que quedaron anulados. Sólo el bloque `invoices` lo trae:
   * el backend lo deriva del rango fiscal, y viaja `null` cuando no pudo derivarlo.
   */
  anuladasCount?: number | null;
  anuladasTotal?: number | null;
}

/** Respuesta ZReportPresent del backend (campos tolerantes) */
export interface CreatedZReport {
  id: string;
  pharmacyId: string;
  /**
   * Estado del libro de venta del cierre: `Completo`, `Pendiente` o `NoAplica`.
   *
   * `Pendiente` significa que el Z quedó registrado y su libro no: el papel ya salió,
   * así que el cierre no se pierde, pero la pantalla no puede decir «listo».
   */
  libroEstado: "Completo" | "Pendiente" | "NoAplica" | null;
  zNumber: number;
  fiscalSerial: string;
  fiscalDate: string;
  totalSales: number | null;
  taxedSales: number | null;
  exemptSales: number | null;
  /**
   * Cifras reales del día cuando el cierre **no trae bloque fiscal** (facturación
   * simple, POS 80, digital): ahí `taxedSales` y `exemptSales` van en cero por
   * diseño y lo vendido vive en el libro de ventas. Ausente en un Z fiscal.
   */
  libroVentas?: { base: number; iva: number; exento: number } | null;
  taxpayers: number | null;
  nonTaxpayers: number | null;
  invoices: ZReportDocRange | null;
  creditNotes: ZReportDocRange | null;
  debitNotes: ZReportDocRange | null;
  /**
   * Ventas del día que no llevan comprobante fiscal (`SIMPLE-`/`POS80-`/`NOFISCAL-`).
   *
   * En modo `fiscal` estas ventas quedan FUERA de `totalSales` y sólo viven acá, así
   * que el total del día las suma una vez. En los modos sin
   * máquina fiscal (`simple`, `pos80`, `digital`) `totalSales` ya declara TODOS los
   * documentos del día —incluidas estas ventas— y este bloque es información: el
   * total del día es `totalSales`, y sumarlo contaba el día dos veces. Los Z viejos
   * de esos modos con el bloque fiscal en 0/0 siguen sumando (`totalDelDiaZ`).
   */
  nonFiscalSales: ZReportDocRange | null;
  taxWithholdingsCount: number | null;
  /** Lectura de la máquina fiscal. `null` si el cierre no la trajo. */
  maquina: ZReportMaquina | null;
  /** Lo que el sistema calculó para el rango del Z. */
  sistema: ZReportSistema | null;
  /** `maquina − sistema`, materializada por el backend. */
  diferencia: ZReportDiferencia | null;
  raw: Record<string, unknown>;
}

export interface ZReportMaquina {
  total: number | null;
  exento: number | null;
  base: number | null;
  iva: number | null;
  docFrom: string | null;
  docTo: string | null;
}

export interface ZReportSistema {
  facturas: number | null;
  total: number | null;
  exento: number | null;
  base: number | null;
  iva: number | null;
}

export interface ZReportDiferencia {
  total: number | null;
  iva: number | null;
  documentosEsperados: number | null;
  documentosSistema: number | null;
}

export interface CreateZReportResult {
  /**
   * El cierre lleva la lectura de la máquina. `false` cuando no vino en el cuerpo ni
   * había captura subida al imprimir: el Z quedó registrado sin la voz de la máquina.
   */
  maquinaPresente?: boolean | null;
  success: boolean;
  statusCode: number;
  message: string;
  report: CreatedZReport | null;
  details: string | null;
}
