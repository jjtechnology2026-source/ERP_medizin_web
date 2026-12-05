/** Un cajero al que se le puede traspasar la caja (S42). */
export interface CashierTraspasoReceiver {
  id: string;
  name: string;
}

export type CashierApprovalStatus = "pending" | "approved" | "rejected" | "unknown";
export type CashierTransactionType = "sale" | "expense" | "refund" | "withdrawal" | "unknown";
export type PaymentMethod = "efectivo" | "dolares" | "tarjeta" | "pagomovil" | "biopago" | "cashea" | "credito" | "divisa_electronica";

export interface CashierCashBox {
  id: string;
  code: string;
  name: string;
  location: string;
  pharmacyId: string;
  baseAmountVes: number;
  baseAmountUsd: number;
  status: string;
}

export interface CashierSession {
  id: string;
  cashBoxId: string;
  cashBoxName: string;
  pharmacyId: string;
  openingAmountVes: number;
  openingAmountUsd: number;
  theoreticalAmountVes: number;
  theoreticalAmountUsd: number;
  closingPhysicalAmountVes: number;
  closingPhysicalAmountUsd: number;
  differenceVes: number;
  differenceUsd: number;
  /** Saldo teórico USD desglosado por origen (efectivo físico vs divisa electrónica). */
  saldoTeoricoUsd?: { efectivo_usd: number; divisa_electronica_usd: number };
  openedByUserId: string;
  openedAt: string | null;
  status: string;
  approvalStatus: CashierApprovalStatus;
}

export interface CashierInvoice {
  id: string;
  controlNumber: string;
  clientName: string;
  clientRif: string;
  totalVes: number;
  baseImponibleVes: number;
  totalExentoVes: number;
  ivaPorcentaje: number;
  ivaMontoVes: number;
  exchangeRate: number;
  emittedAt: string | null;
  pdfUrl: string;
  pharmacyId: string;
  lines: CashierInvoiceLine[];
  /**
   * Clase fiscal del comprobante que emitió el backend. Ausente en las filas
   * viejas, que son fiscales; `"no_fiscal"` es el modo `simple`.
   */
  tipoComprobante?: "fiscal" | "no_fiscal" | null;
}

export interface CashierInvoiceLine {
  id: string;
  description: string;
  quantity: number;
  unitPriceVes: number;
  vatPercentage: number;
  subtotalVes?: number;
  productoId?: string;
  discount?: number;
}

/** Item shape of a quote line, mirroring the backend `orders.medications` row. */
export interface QuoteMedication {
  brand?: string;
  activeIngredient?: string;
  dosage?: string;
  tablets?: string;
  barCode?: string;
  name?: string;
  image?: string;
  category?: string;
  subcategory?: string;
  price?: number;
  quantity?: number | null;
  stock?: number;
  description?: string;
  controlled?: boolean;
  vat?: number;
  antibiotic?: boolean;
  minimum?: number;
  discount?: number | null;
}

/** Client shape of a quote, mirroring the backend `orders.client` row. */
export interface QuoteClient {
  id?: string;
  tipo_documento?: string;
  documento?: string;
  name?: string;
  email?: string;
  direccion?: string;
  phone?: string;
  retencion?: number | null;
}

export interface PendingQuote {
  id: string;
  quoteNumber: string;
  clientName: string;
  clientDocument: string;
  date: string | null;
  totalUsd: number;
  totalVes: number;
  rate: number;
  saleStatus: string;
  /** Full quote rows so the POS cart can hydrate the items, client and pharmacy. */
  medications: QuoteMedication[];
  client: QuoteClient;
  idPharmacy?: string;
  pharmacy?: string;
}

export interface CashierInvoiceDetail {
  id: string;
  controlNumber: string;
  emittedAt: string | null;
  clientName: string;
  clientRif: string;
  clientDocType: string;
  clientDoc: string;
  baseImponibleVes: number;
  totalExentoVes: number;
  ivaPorcentaje: number;
  ivaMontoVes: number;
  igtfMontoVes: number | null;
  totalVes: number;
  totalUsd: number;
  exchangeRate: number | null;
  pdfUrl: string | null;
  observaciones: string | null;
  retencionAplicada: number | null;
  ivaRetenidoClienteVes: number | null;
  ivaAPagarEmpresaVes: number | null;
  lines: CashierInvoiceLine[];
  transacciones: CashierPaymentTransaction[];
}

export interface CashierPaymentTransaction {
  id: string;
  tipo: string;
  metodoPago: string;
  moneda: string;
  montoOriginal: number;
  montoVes: number;
  tasaCambio: number | null;
  descripcion: string | null;
  fechaHora: string;
}

export interface CashierTransaction {
  id: string;
  type: CashierTransactionType;
  description: string;
  currency: "VES" | "USD";
  paymentMethod: string;
  originalAmount: number;
  amountVes: number;
  occurredAt: string | null;
  voided: boolean;
}

export interface CashierClosePhysicalCount {
  efectivo_ves: number;
  tarjeta_ves: number;
  otros_ves: number;
  pago_movil_ves: number;
  biopago_ves: number;
  cashea_ves: number;
  efectivo_usd: number;
  tarjeta_usd: number;
  otros_usd: number;
  divisa_electronica_usd: number;
}

export interface CashPayment {
  type: "efectivo";
  amount: number;
  change: number;
}

export interface DollarPayment {
  type: "dolares";
  amount: number;
  change: number;
}

export interface CardPayment {
  type: "tarjeta";
  amount: number;
  punto: string;
  cardType: string;
  reference: string;
  /** Cuenta bancaria de destino (id) seleccionada por el cajero para el pago. */
  bankAccountId?: string;
}

export interface MobilePayment {
  type: "pagomovil";
  amount: number;
  reference: string;
  bank: string;
  /** Cuenta bancaria de destino (id) seleccionada por el cajero para el pago. */
  bankAccountId?: string;
}

export interface BiopagoPayment {
  type: "biopago";
  amount: number;
  reference: string;
  bank: string;
}

export interface CasheaPayment {
  type: "cashea";
  amount: number;
  /** Cuenta bancaria de destino (id) seleccionada por el cajero para el pago. */
  bankAccountId?: string;
}

export interface CreditPayment {
  type: "credito";
  amount: number;
}

export interface DivisaElectronicaPayment {
  type: "divisa_electronica";
  amount: number;
  /** Cuenta bancaria de la divisa (caja electrónica USD) destinataria del pago. */
  bankAccountId?: string;
}

export type Payment = CashPayment | DollarPayment | CardPayment | MobilePayment | BiopagoPayment | CasheaPayment | CreditPayment | DivisaElectronicaPayment;

export interface CashierWorkflowState {
  isLoading: boolean;
  isSubmitting: boolean;
  isCashierRole: boolean;
  cashBoxes: CashierCashBox[];
  activeSession: CashierSession | null;
  sessionInvoices: CashierInvoice[];
  sessionTransactions: CashierTransaction[];
  selectedCashBoxId: string | null;
  errorMessage: string | null;
  infoMessage: string | null;
  /** Último número de cotización guardado (COT-...) para mostrar en pantalla. */
  lastQuoteNumber: string | null;
  /** null = sin verificar; true/false = resultado del ultimo chequeo de /health fiscal. */
  fiscalAvailable: boolean | null;
}

export interface MovimientoCajaPayload {
  moneda: string;
  monto_original: number;
  tasa_cambio?: number;
  metodo_pago: string;
  descripcion?: string;
  /** Cuenta bancaria de destino para pagos electrónicos (pagomovil/tarjeta). */
  bank_account_id?: string;
}

/** Cuenta bancaria de la farmacia (`GET /admin/bank-accounts`). */
export interface CashierBankAccount {
  id: string;
  banco: string;
  numero_cuenta: string;
  alias?: string;
  tipo: "banco" | "efectivo" | "efectivo_usd" | "divisa_electronica";
  activa: boolean;
}

export interface CreateInvoicePayload {
  sesion_caja_id: string;
  numero_control: string;
  cliente_nombre: string;
  cliente_rif: string;
  tasa_cambio: number;
  observaciones?: string;
  detalles: {
    producto_id: string;
    descripcion: string;
    cantidad: number;
    precio_unitario_ves: number;
    iva_porcentaje: number;
  }[];
  movimientos_caja: MovimientoCajaPayload[];
}

export interface CloseSessionPayload {
  caja_id: string;
  conteo_fisico: CashierClosePhysicalCount;
  observaciones?: string;
  /**
   * S42: siempre `true`. El cierre manual de sesión no existe —la sesión la
   * cierra sólo su reporte Z— así que este endpoint sólo puede traspasar la
   * caja; el tipo lo impide en tiempo de compilación.
   */
  abrir_nuevo_turno: true;
  /** Cajero que recibe la caja. Obligatorio: sin receptor no hay traspaso. */
  nuevo_cajero_id: string;
}

/** Un método de pago dentro del desglose de un turno (GET /admin/sesiones/:id/desglose). */
export interface TurnoMetodoDesglose {
  metodo: string;
  esperado_ves: number;
  contado_ves: number;
  diferencia_ves: number;
  esperado_usd: number;
  contado_usd: number;
  diferencia_usd: number;
}

/**
 * Un turno de la sesión: el tramo que trabajó un cajero. La sesión es el período
 * de un Z y puede tener varios turnos adentro; el traspaso es la frontera.
 */
export interface TurnoDesglose {
  usuario_id: string;
  desde: string | null;
  hasta: string | null;
  monto_inicial_ves: number;
  monto_inicial_usd: number;
  ventas_ves: number;
  ventas_usd: number;
  metodos: TurnoMetodoDesglose[];
}

/** Desglose de la sesión con la suma de los turnos contra el total que sella el Z. */
export interface SesionDesglose {
  sesion_id: string;
  caja: string;
  turnos: TurnoDesglose[];
  total_sesion_ves: number;
  total_sesion_usd: number;
  suma_turnos_ves: number;
  suma_turnos_usd: number;
  diferencia_ves: number;
  diferencia_usd: number;
  cuadra: boolean;
  z_number: number | null;
}
