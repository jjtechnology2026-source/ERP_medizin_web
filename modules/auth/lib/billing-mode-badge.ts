/**
 * Presentación del badge de modo de facturación del navbar.
 *
 * El badge nació binario (`usesDigitalBilling ? "Digital" : "Fiscal"`), así que
 * una farmacia en `simple` —no factura por el backend, pero tampoco emite por
 * máquina fiscal— se pintaba como "Fiscal" y la pantalla contradecía la fila
 * `pharmacies.modo_facturacion` que el backend ya había guardado.
 *
 * Acá no se decide el modo: llega ya resuelto por `resolveModoFacturacion`
 * (que es la única derivación, en `modules/auth/api/auth.services.ts`). Esta
 * función sólo traduce ese modo a lo que se ve.
 */

export type BillingMode = "digital" | "fiscal" | "simple" | "pos80";

export type BillingBadgeTone = "emerald" | "amber" | "sky";

export type BillingBadge = {
  mode: BillingMode;
  label: string;
  title: string;
  tone: BillingBadgeTone;
};

const BADGES: Record<BillingMode, BillingBadge> = {
  digital: {
    mode: "digital",
    label: "Digital",
    title: "Facturación electrónica activada",
    tone: "emerald",
  },
  fiscal: {
    mode: "fiscal",
    label: "Fiscal",
    title: "Facturación fiscal — máquina fiscal",
    tone: "amber",
  },
  pos80: {
    mode: "pos80",
    label: "POS 80",
    title: "Comprobante no fiscal — impresora de 80 mm",
    tone: "sky",
  },
  simple: {
    mode: "simple",
    label: "Simple",
    title: "Facturación simple — comprobante no fiscal",
    tone: "sky",
  },
};

/**
 * Badge del modo recibido. Cualquier cosa que no sea uno de los tres modos
 * válidos cae en `fiscal`: es el modo que no promete comprobante no fiscal, así
 * que un valor raro nunca hace creer que la caja emite algo que no emite.
 */
export function resolveBillingBadge(mode?: BillingMode | null): BillingBadge {
  if (mode && mode in BADGES) return BADGES[mode];
  return BADGES.fiscal;
}
