// Montos que el cajero cuenta fisicamente antes de cerrar el turno.
//
// Una sola definicion de los campos de conteo: la usa la grilla de escritorio y
// el sheet de conteo del telefono (T6). Los nombres de campo se mantienen tal
// cual los espera `requestCloseSession`, que no cambia.

export interface PhysicalCount {
  efectivo_ves: number;
  efectivo_usd: number;
  tarjeta_ves: number;
  tarjeta_usd: number;
  pagomovil_ves: number;
  biopago_ves: number;
  cashea_ves: number;
  otros_ves: number;
  otros_usd: number;
  divisa_electronica_usd: number;
}

export interface CountField {
  field: keyof PhysicalCount;
  /** Etiqueta visible; el sufijo Bs/USD distingue la moneda del conteo. */
  label: string;
}

/**
 * Los montos que se cuentan.
 *
 * Tienen que estar todos los métodos que el esperado puede tener, o el método que
 * falte aparece como faltante en el cierre. `otros_ves` y `cashea_ves` se
 * persisten (los manda el payload) pero no se piden: `otros` no tiene forma de
 * contarse por separado, y Cashea es una cuenta por cobrar —no hay efectivo de
 * Cashea en el cajón—, así que pedirlo generaba un sobrante por ese monto.
 */
export const COUNT_FIELDS: CountField[] = [
  { field: "efectivo_ves", label: "Efectivo Bs" },
  { field: "efectivo_usd", label: "Efectivo USD" },
  { field: "tarjeta_ves", label: "Tarjeta Bs" },
  { field: "tarjeta_usd", label: "Tarjeta USD" },
  { field: "pagomovil_ves", label: "Pago Móvil Bs" },
  { field: "biopago_ves", label: "Biopago Bs" },
  { field: "divisa_electronica_usd", label: "Divisa Electrónica USD" },
  { field: "otros_usd", label: "Otros USD" },
];

export function emptyPhysicalCount(): PhysicalCount {
  return {
    efectivo_ves: 0,
    efectivo_usd: 0,
    tarjeta_ves: 0,
    pagomovil_ves: 0,
    biopago_ves: 0,
    cashea_ves: 0,
    tarjeta_usd: 0,
    otros_ves: 0,
    otros_usd: 0,
    divisa_electronica_usd: 0,
  };
}

/** El input puede llegar vacio: se comporta como cero, igual que antes. */
export function parseCountInput(value: string): number {
  return parseFloat(value) || 0;
}

/** Cuantos de los montos pedidos ya tienen un valor distinto de cero. */
/**
 * Totales del conteo por moneda, con todos los métodos contados.
 *
 * Vive acá y no en la pantalla para que el número que se muestra y el que se manda
 * al backend salgan de la misma definición: si diverge, el cajero ve un descuadre
 * distinto del que se persiste.
 */
export function physicalTotals(counts: PhysicalCount): { ves: number; usd: number } {
  const round2 = (valor: number) => Math.round(valor * 100) / 100;
  return {
    ves: round2(
      counts.efectivo_ves +
        counts.tarjeta_ves +
        counts.pagomovil_ves +
        counts.biopago_ves +
        counts.otros_ves,
    ),
    usd: round2(
      counts.efectivo_usd +
        counts.tarjeta_usd +
        counts.divisa_electronica_usd +
        counts.otros_usd,
    ),
  };
}

export function countFilledFields(counts: PhysicalCount): number {
  return COUNT_FIELDS.filter(({ field }) => counts[field] > 0).length;
}
