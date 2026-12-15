// Cashea se cobra en divisas (el cajero escribe $), pero la orden guarda el
// monto en Bs igual que tarjeta / pago movil / biopago. Estas conversiones son
// SOLO de presentacion en el dialogo de cobro: el monto persistido y el payload
// que viaja al backend (`method: "cashea"`, `amount` en Bs) no cambian.

import { toBs2 } from "./money.ts";

/** Divisas que escribe el cajero -> monto en Bs que se guarda en la orden. */
export function casheaBsFromUsd(usd: number, rate: number): number {
  if (!Number.isFinite(usd) || !Number.isFinite(rate) || rate <= 0) return 0;
  return toBs2(usd * rate);
}

/** Monto en Bs guardado en la orden -> divisas que se muestran en el campo. */
export function casheaUsdFromBs(bs: number, rate: number): number {
  if (!Number.isFinite(bs) || !Number.isFinite(rate) || rate <= 0) return 0;
  return toBs2(bs / rate);
}
