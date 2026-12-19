// Intencion de venta en la base local del sidecar (S26 / casos B2 y D11 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El POS imprime el ticket antes de persistir la venta. Para que un corte entre
// las dos cosas no deje papel entregado sin venta, `registerSale` anota la
// intencion en SQLite ANTES de imprimir o cobrar y la limpia cuando la venta se
// guarda (o cuando el cajero cancela). Si la base no puede escribir (modo solo
// lectura, disco lleno) o hay un comprobante sin reconciliar, la venta no se
// cobra: la respuesta trae el codigo y el mensaje para el cajero.

import {
  clearSaleIntent,
  openSaleIntent,
  type SaleIntentCallResult,
} from "@/modules/offline/lib/sale-intent-client.ts";

export const offlineSaleIntentService = {
  /** Anota la intencion antes de imprimir/cobrar. */
  open: (orderId: string): Promise<SaleIntentCallResult> => openSaleIntent(orderId),
  /** Limpia la intencion cuando la venta se persiste o el cajero cancela. */
  clear: (orderId: string): Promise<SaleIntentCallResult> => clearSaleIntent(orderId),
};
