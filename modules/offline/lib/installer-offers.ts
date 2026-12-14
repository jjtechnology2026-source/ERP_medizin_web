// Descarga del instalador desde la web (S13 de
// `odd/tasks/pos-offline-desktop.md`).
//
// La oferta vive debajo del login y SOLO en la web: el ejecutable ya instalado
// no se descarga a si mismo. Si no hay URL configurada no se muestra nada, para
// no dejar nunca un boton roto.
//
// Puro a proposito: recibe capacidades y URLs, devuelve la lista. Asi se prueba
// sin navegador.

import type { Capabilities } from "./capabilities.ts";

export type InstallerId = "windows" | "linux" | "deb";

export interface InstallerUrls {
  windows?: string | null;
  linux?: string | null;
  deb?: string | null;
}

export interface InstallerOffer {
  id: InstallerId;
  label: string;
  url: string;
}

const OFFER_ORDER: ReadonlyArray<{ id: InstallerId; label: string }> = [
  { id: "windows", label: "Descargar para Windows" },
  { id: "linux", label: "Descargar para Linux" },
  { id: "deb", label: "Descargar paquete .deb" },
];

/**
 * Acepta solo URLs navegables: `http(s)` absolutas o rutas del mismo origen.
 * Rechaza esquemas peligrosos (`javascript:`, `data:`), protocolos que no
 * corresponden (`ftp:`), URLs de protocolo relativo (`//otro-dominio`) y la raiz
 * sola, que no descarga nada.
 */
function safeInstallerUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;

  const url = raw.trim();
  if (url.length <= 1) return null;

  const lower = url.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) return url;
  if (url.startsWith("/") && !url.startsWith("//")) return url;

  return null;
}

export function resolveInstallerOffers(
  capabilities: Capabilities | null | undefined,
  urls: InstallerUrls = {},
): InstallerOffer[] {
  // Solo la web ofrece descargas: en el ejecutable no tiene sentido.
  if (!capabilities || capabilities.runtime !== "web") return [];

  const offers: InstallerOffer[] = [];
  for (const { id, label } of OFFER_ORDER) {
    const url = safeInstallerUrl(urls[id]);
    if (url) offers.push({ id, label, url });
  }

  return offers;
}
