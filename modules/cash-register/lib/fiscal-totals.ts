// Totales fiscales del carrito, SIEMPRE en Bs y con la MISMA matematica que la
// maquina fiscal (ver money.ts fiscalPrinterTotal y hka80 brand.py
// `_fiscal_total`): se redondea el precio NETO unitario y recien entonces se
// multiplica por cantidad y por (1 + alicuota); el redondeo final es del total.
//
// Antes se redondeaba el total de LINEA, lo que daba un centimo distinto al de
// la factura y al de la maquina (100,50 x 3 al 16%: 301,50 aca vs 301,51 alla).
// Ese centimo diario es el que obligaba al backend a reescribir un pago para que
// las sumas cuadraran. Un solo redondeo, un solo total.

import { toBs2 } from "./money.ts";

export interface FiscalMedication {
  price: number;
  quantity: number;
  vat?: number;
}

export interface FiscalTotals {
  /** Total del carrito en Bs (suma de lineas fiscales). */
  totalBs: number;
  /** IVA total en Bs. */
  totalVatBs: number;
  /** Monto exento en Bs (lineas con IVA 0). */
  exemptTotalBs: number;
  /** Base imponible en Bs (lineas gravadas, sin IVA). */
  taxableBaseBs: number;
  /** IVA en Bs agrupado por alicuota. */
  vatByRateBs: Record<number, number>;
  itemCount: number;
}

export function computeFiscalTotals(
  medications: FiscalMedication[],
  rate: number,
): FiscalTotals {
  let totalBs = 0;
  let totalVatBs = 0;
  let exemptTotalBs = 0;
  let taxableBaseBs = 0;
  let itemCount = 0;
  const vatByRateBs: Record<number, number> = {};
  const vatPorTasaCrudo: Record<number, number> = {};

  for (const med of medications) {
    const vat = med.vat ?? 0;
    // Precio unitario CON IVA en Bs, y su neto redondeado: el redondeo que hace
    // la maquina. No se redondea el total de linea.
    const unitConIvaBs = toBs2(med.price * rate);
    const netoUnitBs = toBs2(unitConIvaBs / (1 + vat / 100));

    const baseLinea = netoUnitBs * med.quantity;
    const ivaLinea = (baseLinea * vat) / 100;

    totalBs += baseLinea + ivaLinea;
    totalVatBs += ivaLinea;
    itemCount += med.quantity;

    if (vat === 0) {
      exemptTotalBs += baseLinea;
    } else {
      taxableBaseBs += baseLinea;
      // Se acumula crudo igual que totalVatBs: si aca se redondeara por linea,
      // la suma de las alicuotas podria no dar el IVA total (8.00 vs 8.01).
      vatPorTasaCrudo[vat] = (vatPorTasaCrudo[vat] || 0) + ivaLinea;
    }
  }

  // El total es el de la maquina: se redondea UNA vez, al final. El desglose se
  // ajusta contra ese total para que base + IVA + exento lo den exacto y la
  // pantalla no invente un centimo por su cuenta.
  const total = toBs2(totalBs);
  let vat = toBs2(totalVatBs);
  let exempt = toBs2(exemptTotalBs);
  let base = toBs2(taxableBaseBs);
  const residual = toBs2(total - (base + vat + exempt));
  if (residual !== 0) {
    if (base > 0) base = toBs2(base + residual);
    else if (exempt > 0) exempt = toBs2(exempt + residual);
    else vat = toBs2(vat + residual);
  }

  // Cada alicuota se redondea una vez, y el residuo del redondeo va a la de
  // mayor monto para que la suma de las alicuotas de exactamente el IVA total.
  let sumaAlicuotas = 0;
  for (const [tasa, monto] of Object.entries(vatPorTasaCrudo)) {
    const n = Number(tasa);
    vatByRateBs[n] = toBs2(monto);
    sumaAlicuotas = toBs2(sumaAlicuotas + vatByRateBs[n]);
  }
  // El residuo se reparte de mayor a menor sin dejar ninguna alicuota negativa
  // y sin perder plata: el desglose tiene que sumar el IVA total SIEMPRE, y con
  // varias tasas chicas la suma de los redondeos puede pasarse del total.
  let sobra = toBs2(vat - sumaAlicuotas);
  for (const tasa of [...Object.keys(vatByRateBs).map(Number)].sort((a, b) => vatByRateBs[b] - vatByRateBs[a])) {
    if (sobra === 0) break;
    const quita = sobra < 0 ? Math.max(sobra, -vatByRateBs[tasa]) : sobra;
    vatByRateBs[tasa] = toBs2(vatByRateBs[tasa] + quita);
    sobra = toBs2(sobra - quita);
  }

  return {
    totalBs: total,
    totalVatBs: vat,
    exemptTotalBs: exempt,
    taxableBaseBs: base,
    vatByRateBs,
    itemCount,
  };
}
