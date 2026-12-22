// Cuadre del Reporte Z.
//
// Un solo lugar para la matematica del Z: total facturado (bruto), devoluciones
// (notas de credito), neto y el desglose por metodo de pago, con las diferencias
// de cuadre. El ticket "No Fiscal" y el dialogo usan esto para que el Z NO se
// imprima si no cuadra ("exacto lo que se vendio").

import type { ModoFacturacion } from "../../auth/api/auth.services.ts";
import { toBs2 } from "./money.ts";
import { paymentLabel } from "./fiscal-fallback-flow.ts";

export interface ZMethodLine {
  label: string;
  amount: number;
}

export interface ZSummaryInput {
  /** Total facturado de la sesion (Σ facturas.total_ves), en Bs. */
  invoicedTotalVes: number;
  /** Cobros por metodo (transacciones tipo venta), en Bs. */
  salesByMethod: ZMethodLine[];
  /** Devoluciones por metodo (transacciones tipo devolucion / NC), en Bs. */
  deviationsByMethod?: ZMethodLine[];
}

export interface ZSummary {
  /** Total facturado (bruto) antes de devoluciones. */
  grossTotal: number;
  /** Total cobrado (bruto) por ventas, antes de devoluciones. */
  grossSales: number;
  totalDeviations: number;
  /** Lo vendido neto = bruto − devoluciones. */
  netTotal: number;
  /** Cobros netos por metodo (ventas − devoluciones). */
  payments: ZMethodLine[];
  /** Σ cobros por metodo − total facturado. Debe ser 0. */
  salesDiff: number;
  /** Σ desglose neto − neto. Debe ser 0. */
  netDiff: number;
  /** true si todo cuadra dentro de la tolerancia (1 centavo). */
  ok: boolean;
  /** Lineas de cuadre para imprimir/mostrar. */
  reconciliation: ZMethodLine[];
}

const TOLERANCE = 0.01;

function sumLines(lines: ZMethodLine[]): number {
  return toBs2(lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0));
}

export function buildZSummary(input: ZSummaryInput): ZSummary {
  const salesByMethod = input.salesByMethod ?? [];
  const deviationsByMethod = input.deviationsByMethod ?? [];

  const grossTotal = toBs2(input.invoicedTotalVes || 0);
  const totalDeviations = sumLines(deviationsByMethod);
  const netTotal = toBs2(grossTotal - totalDeviations);

  const salesSum = sumLines(salesByMethod);
  const salesDiff = toBs2(salesSum - grossTotal);

  // Neto por metodo: ventas menos devoluciones del mismo metodo.
  const map = new Map<string, number>();
  for (const l of salesByMethod) {
    map.set(l.label, toBs2((map.get(l.label) ?? 0) + (Number(l.amount) || 0)));
  }
  for (const l of deviationsByMethod) {
    map.set(l.label, toBs2((map.get(l.label) ?? 0) - (Number(l.amount) || 0)));
  }
  const payments = [...map.entries()]
    .filter(([, amount]) => Math.abs(amount) > 0.0001)
    .map(([label, amount]) => ({ label, amount }));

  const netDiff = toBs2(sumLines(payments) - netTotal);

  return {
    grossTotal,
    grossSales: salesSum,
    totalDeviations,
    netTotal,
    payments,
    salesDiff,
    netDiff,
    ok: Math.abs(salesDiff) <= TOLERANCE && Math.abs(netDiff) <= TOLERANCE,
    reconciliation: [
      { label: "Cuadre ventas", amount: salesDiff },
      { label: "Cuadre neto", amount: netDiff },
    ],
  };
}

// --- Resumen de la sesion (Z y X comparten la misma matematica) ---

export interface SessionSummaryTransaction {
  type?: string;
  paymentMethod?: string;
  amountVes?: number;
}

export interface SessionSummaryInvoice {
  totalVes?: number;
}

export interface SessionSummary {
  /** Cobros por metodo (transacciones tipo venta), en Bs. */
  paymentBreakdown: ZMethodLine[];
  /** Devoluciones / notas de credito por metodo, en Bs. */
  deviationsByMethod: ZMethodLine[];
  summary: ZSummary;
}

/**
 * Arma el cuadre de la sesion desde las transacciones y facturas cargadas.
 * Lo usan el reporte Z y el X "No Fiscal": un solo lugar para que no se separen.
 */
export function buildSessionSummary(input: {
  sessionInvoices?: SessionSummaryInvoice[];
  sessionTransactions?: SessionSummaryTransaction[];
}): SessionSummary {
  const transactions = input.sessionTransactions ?? [];

  const salesMap = new Map<string, number>();
  for (const t of transactions) {
    if (t.type !== "sale") continue;
    const label = paymentLabel(t.paymentMethod);
    salesMap.set(label, (salesMap.get(label) ?? 0) + (Number(t.amountVes) || 0));
  }

  const devMap = new Map<string, number>();
  for (const t of transactions) {
    if (t.type !== "devolucion" && t.type !== "refund") continue;
    const label = paymentLabel(t.paymentMethod);
    devMap.set(label, (devMap.get(label) ?? 0) + (Number(t.amountVes) || 0));
  }

  const invoicedTotalVes = (input.sessionInvoices ?? []).reduce(
    (sum, inv) => sum + (Number(inv.totalVes) || 0),
    0,
  );

  const paymentBreakdown = [...salesMap.entries()].map(([label, amount]) => ({ label, amount }));
  const deviationsByMethod = [...devMap.entries()].map(([label, amount]) => ({ label, amount }));

  return {
    paymentBreakdown,
    deviationsByMethod,
    summary: buildZSummary({ invoicedTotalVes, salesByMethod: paymentBreakdown, deviationsByMethod }),
  };
}

/** Diferencia visible entre las órdenes y la máquina fiscal. */
export interface AvisoDiferenciaMaquina {
  /** `maquina − sistema`, ya redondeada a dos decimales. */
  monto: number;
  documentosMaquina: number | null;
  documentosSistema: number | null;
}

/**
 * Aviso de diferencia entre las órdenes y la máquina fiscal (regla E).
 *
 * Devuelve `null` cuando no hay nada que avisar: sin lectura de máquina no existe
 * comparación, y un cero contra cero no es una diferencia. Cuando hay aviso **no
 * bloquea nada**: gana la máquina, y esto sólo lo hace visible con el monto y los
 * documentos.
 */
export function avisoDeDiferenciaMaquina(
  reporte?:
    | {
        diferencia?: {
          total?: number | null;
          documentosEsperados?: number | null;
          documentosSistema?: number | null;
        } | null;
      }
    | null,
): AvisoDiferenciaMaquina | null {
  const diferencia = reporte?.diferencia;
  if (!diferencia) return null;

  const monto = typeof diferencia.total === "number" ? diferencia.total : 0;
  const documentosMaquina =
    typeof diferencia.documentosEsperados === "number" ? diferencia.documentosEsperados : null;
  const documentosSistema =
    typeof diferencia.documentosSistema === "number" ? diferencia.documentosSistema : null;
  const documentosDistintos =
    documentosMaquina !== null && documentosSistema !== null && documentosMaquina !== documentosSistema;

  if (Math.abs(monto) < 0.005 && !documentosDistintos) return null;

  return {
    monto: Math.round(monto * 100) / 100,
    documentosMaquina,
    documentosSistema,
  };
}

/**
 * Si el cierre que acaba de registrarse tiene que avisar que quedó sin la lectura
 * de la máquina.
 *
 * El aviso sólo tiene sentido donde HAY máquina: en `digital`, `simple` y POS 80 el
 * Z se agrega del sistema (S5), así que no hay lectura que pueda faltar. Avisar en
 * cada cierre de esas farmacias enseña al operador a ignorar el aviso que sí importa.
 *
 * Vive acá, y no en dos lugares del diálogo, porque la decisión se tomaba por
 * duplicado en el camino de la impresión y en el del alta: dos copias que podían
 * separarse.
 */
export function avisoSinLecturaMaquina(
  /** `null` cuando el backend no dijo nada del cierre: no se avisa lo que no se sabe. */
  maquinaPresente: boolean | null | undefined,
  modo: ModoFacturacion,
): boolean {
  return maquinaPresente === false && modo === "fiscal";
}

/** Total del día de un cierre, separado por origen del comprobante. */
export interface TotalDelDiaZ {
  /**
   * Lo que el bloque fiscal declaró (`total_sales` del backend).
   *
   * En modo `fiscal` es sólo la máquina. En los modos sin máquina fiscal
   * (`simple`, `pos80`, `digital`) el backend declara acá TODOS los documentos del
   * día, incluidas las ventas sin comprobante.
   */
  fiscal: number;
  /** Ventas del día que no llevan comprobante fiscal (`SIMPLE-`/`POS80-`/`NOFISCAL-`). */
  sinComprobante: number;
  /** Lo que vendió la farmacia ese día, sin importar el papel. */
  total: number;
}

/**
 * Si el modo cierra sin máquina fiscal. Un modo desconocido cae del lado fiscal,
 * con el mismo criterio defensivo que `cierrePorModo`: lo que no sabemos leer no
 * puede ser justamente el que deja de sumar.
 */
function cierraSinMaquinaFiscal(modo: ModoFacturacion | null | undefined): boolean {
  return modo === "simple" || modo === "pos80" || modo === "digital";
}

/** Documentos que el bloque fiscal declaró para el día (`invoices.count`). */
function documentosDelBloqueFiscal(reporte: {
  invoices?: { count?: number | null } | null;
  /** El listado publica el conteo plano, sin el bloque `invoices`. */
  invoiceCount?: number | null;
}): number {
  return Number(reporte.invoices?.count ?? reporte.invoiceCount) || 0;
}

/**
 * Cuánto se vendió en el día, según el cierre que acaba de registrarse.
 *
 * El modo decide cómo se arma, porque `total_sales` **no significa lo mismo en
 * todos los modos**:
 *
 * - `fiscal`: `total_sales` es sólo el bloque fiscal y las ventas sin comprobante
 *   (`no_fiscal`) quedan fuera, así que el total del día se arma sumando los dos
 *   bloques (S4, sin cambios).
 * - sin máquina fiscal (`simple`, `pos80`, `digital`): el backend declara en
 *   `total_sales` TODOS los documentos del día (`Σ total_ves`, incluidas las ventas
 *   `SIMPLE-`/`POS80-`/`NOFISCAL-`) y llena `non_fiscal_sales` como información.
 *   Sumar los dos bloques contaba el día dos veces: el Z #58 de Tía daba
 *   Bs 338.556,44 en un día que vendió Bs 169.278,22 (`odd/tasks/z-report-modos-sin-maquina.md`, S2).
 * - sin máquina fiscal con la **forma vieja** (`total_sales` en 0 e `invoices.count`
 *   en 0, de los Z guardados antes del backfill): sigue sumando como antes, para no
 *   romper los Z viejos de otras farmacias.
 *
 * No se toca el campo del backend a propósito: `total_sales` es el bloque fiscal que
 * consumen los workers del Z, la alerta `ventas_sin_comprobante` y el archivo que se
 * le entrega al ente.
 */
export function totalDelDiaZ(
  reporte: {
    totalSales?: number | null;
    nonFiscalSales?: { total?: number | null } | null;
    invoices?: { count?: number | null } | null;
    invoiceCount?: number | null;
  },
  /** Modo de facturación de la farmacia. Sin modo (o desconocido) se resuelve como `fiscal`. */
  modo?: ModoFacturacion | null,
): TotalDelDiaZ {
  const fiscal = toBs2(Number(reporte.totalSales) || 0);
  const sinComprobante = toBs2(Number(reporte.nonFiscalSales?.total) || 0);

  // Modo fiscal: los dos bloques son ventas distintas y se suman. Es también la
  // salida para un modo que no sabemos leer.
  if (!cierraSinMaquinaFiscal(modo)) {
    return { fiscal, sinComprobante, total: toBs2(fiscal + sinComprobante) };
  }

  // Sin máquina fiscal, forma nueva: el bloque fiscal ya es el día completo y
  // `non_fiscal_sales` es información. Se reconoce por el monto o por los documentos
  // que el bloque declara (los Z legacy que ya declaraban documentos son esta forma).
  if (fiscal > 0 || documentosDelBloqueFiscal(reporte) > 0) {
    return { fiscal, sinComprobante, total: fiscal };
  }

  // Sin máquina fiscal, forma vieja (bloque en 0/0): el día esta en el bloque sin
  // comprobante y se sigue sumando, como antes del cambio del backend.
  return { fiscal, sinComprobante, total: toBs2(fiscal + sinComprobante) };
}
