import { describeErrorBody } from "../../core/lib/error-message.ts";

const BASE_URL = "http://127.0.0.1:8000";

/** Opciones de una lectura de estado: `signal` aborta y cierra el socket. */
export interface FiscalRequestOptions {
  signal?: AbortSignal;
}

export type FiscalBrand = "hka80" | "bematech";

export interface FiscalSerialPort {
  device: string;
  description: string;
  hwid?: string;
  interface?: "usb" | "serial";
  fiscal?: boolean;
}

export interface FiscalPortInfo {
  serial_port: string;
  interface: "usb" | "serial";
  detected?: {
    device: string;
    description: string;
    interface: "usb" | "serial";
  } | null;
}

// Marca activa: decide si se usan las rutas raíz (hka80) o /bematech/*.
// Se inicializa desde localStorage para que todos los consumidores del
// singleton (store, dialogs) enruten a la misma marca sin coordinación.
let activeBrand: FiscalBrand = "hka80";

export function setFiscalBrand(brand: FiscalBrand): void {
  activeBrand = brand;
  if (typeof window !== "undefined") {
    window.localStorage.setItem("fiscal-implementation", brand);
  }
}

export function getFiscalBrand(): FiscalBrand {
  return activeBrand;
}

function brandPrefix(): string {
  return activeBrand === "bematech" ? "/bematech" : "";
}

if (typeof window !== "undefined") {
  const stored = window.localStorage.getItem("fiscal-implementation");
  if (stored === "hka80" || stored === "bematech") {
    activeBrand = stored;
  }
}

export interface FiscalCustomer {
  name: string;
  document: string;
  address?: string;
  phone?: string;
}

export interface FiscalInvoiceItem {
  description: string;
  quantity: number | string;
  unit_price: number | string;
  tax_code: "EXENTO" | "IVA_GENERAL" | "IVA_REDUCIDO" | "IVA_ADICIONAL" | "PERCIBIDO";
  sku?: string;
  discount_amount?: number | string;
}

export interface FiscalPayment {
  method: "cash" | "card" | "credit_card" | "transfer" | "mobile_payment" | "other";
  amount: number | string;
  currency?: "VES" | "USD";
  exchange_rate?: number | string;
  reference?: string;
}

export interface FiscalInvoicePayload {
  customer: FiscalCustomer;
  items: FiscalInvoiceItem[];
  payments: FiscalPayment[];
  prices_include_tax?: boolean;
  invoice_number?: string;
  notes?: string;
  dry_run?: boolean;
}

export interface FiscalCreditNotePayload extends FiscalInvoicePayload {
  affected_fiscal_number: string;
  affected_invoice_date?: string;
  reason?: string;
}

export interface FiscalInvoiceResponse {
  status: string;
  total: number;
  dry_run: boolean;
  commands: Array<{
    command: string;
    frame_hex: string;
    response: Record<string, string | number>;
    data?: string | null;
  }>;
  planned_commands: string[];
  message?: string | null;
  fiscal_number?: string | null;
  fiscal_serial?: string | null;
}

export interface FiscalReportZResponse {
  printed: boolean;
  print_error?: string | null;
  command?: string | null;
  frame_hex?: string | null;
  response?: Record<string, string | number> | null;
  z_number?: number | null;
  fiscal_serial?: string | null;
  report?: Record<string, unknown>;
}

export interface FiscalReportXResponse {
  command: string;
  frame_hex: string;
  response: Record<string, string | number>;
  data?: string | null;
}

const api = {
  /**
   * `options.signal` aborta la peticion y con ella el socket: sin eso, una
   * lectura que se da por vencida deja la conexion abierta.
   */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: FiscalRequestOptions,
  ): Promise<T> {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: options?.signal,
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => ({ detail: res.statusText }));
      throw new Error(describeErrorBody(detail) || `Fiscal printer error: ${res.status}`);
    }
    return res.json();
  },

  // `GET /health` y `GET /printer/status` son lecturas de estado: el que
  // pregunta les pone tope. El resto (facturar, Z) necesita su propio tiempo:
  // un tope de 2 s ahi rompe la emision del comprobante.
  async getHealth(options?: FiscalRequestOptions) {
    return api.request<any>("GET", `${brandPrefix()}/health`, undefined, options);
  },

  async setSerialPort(serialPort: string): Promise<{ status: string; serial_port: string }> {
    return api.request("PUT", `${brandPrefix()}/config/serial-port`, { serial_port: serialPort });
  },

  async listSerialPorts(): Promise<{ ports: FiscalSerialPort[] }> {
    return api.request("GET", `${brandPrefix()}/config/serial-ports`);
  },

  // Puerto Bematech actual + deteccion automatica (USB/COM).
  async getCurrentPort(): Promise<FiscalPortInfo> {
    return api.request("GET", `${brandPrefix()}/config/current`);
  },

  // Detecta la impresora fiscal y la aplica automaticamente.
  async detectAndApplyPort(): Promise<FiscalPortInfo> {
    return api.request("POST", `${brandPrefix()}/config/detect`);
  },

  async getPrinterStatus(options?: FiscalRequestOptions) {
    return api.request<any>("GET", `${brandPrefix()}/printer/status`, undefined, options);
  },

  async createInvoice(payload: FiscalInvoicePayload): Promise<FiscalInvoiceResponse> {
    return api.request("POST", `${brandPrefix()}/invoices`, payload);
  },

  async createCreditNote(payload: FiscalCreditNotePayload): Promise<FiscalInvoiceResponse> {
    return api.request("POST", `${brandPrefix()}/credit-notes`, payload);
  },

  async reportZ(): Promise<FiscalReportZResponse> {
    return api.request("POST", `${brandPrefix()}/reports/z`, { confirm: true });
  },

  async reportX(): Promise<FiscalReportXResponse> {
    return api.request("POST", `${brandPrefix()}/reports/x`);
  },

  async forceUpdate(): Promise<{ status: string; version: string }> {
    return api.request("POST", "/update");
  },
};

export default api;
