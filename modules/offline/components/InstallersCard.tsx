// Descarga del instalador en la cabecera del login (S13 de
// `odd/tasks/pos-offline-desktop.md`).
//
// En la web se ofrece el ejecutable; en el ejecutable no se renderiza nada
// (ya esta instalado y no se descarga a si mismo). Sin URLs configuradas
// tampoco se muestra: nunca un boton roto.
//
// Vive arriba, debajo del logo, para que al entrar se vea sin hacer scroll.

import type { ReactNode } from "react";
import { FaWindows, FaLinux } from "react-icons/fa";
import { HiOutlineDownload, HiOutlineCube } from "react-icons/hi";
import { resolveInstallerOffers, type InstallerId } from "../lib/installer-offers.ts";
import { INSTALLER_URLS } from "../lib/installer-config.ts";
import { CAPABILITIES } from "../lib/platform.ts";

export interface InstallersCardUrls {
  windows?: string | null;
  linux?: string | null;
  deb?: string | null;
}

const OS_NAME: Record<InstallerId, string> = {
  windows: "Windows",
  linux: "Linux",
  deb: "Linux (.deb)",
};

const OS_ICON: Record<InstallerId, ReactNode> = {
  windows: <FaWindows size={14} aria-hidden="true" />,
  linux: <FaLinux size={14} aria-hidden="true" />,
  deb: <HiOutlineCube size={14} aria-hidden="true" />,
};

export default function InstallersCard({ urls }: { urls?: InstallersCardUrls } = {}) {
  // Si la pagina pasa las URLs leidas en el servidor, mandan esas; si no, las
  // del build (INSTALLER_URLS). Sin URLs no se renderiza nada.
  const offers = resolveInstallerOffers(CAPABILITIES, urls ?? INSTALLER_URLS);
  if (offers.length === 0) return null;

  // El primero es el que manda (Windows): boton principal; el resto, enlaces.
  const [primary, ...secondary] = offers;

  return (
    <div className="relative z-20 flex w-full flex-col items-center gap-1.5">
      <a
        href={primary.url}
        download
        aria-label={primary.label}
        className="inline-flex items-center gap-2 rounded-full border border-white/25 bg-white/10 px-4 py-2 text-xs font-black text-white shadow-[0_12px_30px_-14px_rgba(2,6,23,0.75)] backdrop-blur transition-colors hover:border-white/40 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 active:scale-[0.98]"
      >
        {OS_ICON[primary.id]}
        <span>Descargar Mara POS para {OS_NAME[primary.id]}</span>
        <HiOutlineDownload size={15} aria-hidden="true" />
      </a>

      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-white/55">
        Instalador oficial · trabaja sin conexión
      </p>

      {secondary.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-0.5">
          {secondary.map((offer) => (
            <a
              key={offer.id}
              href={offer.url}
              download
              className="text-[11px] font-semibold text-white/55 underline-offset-4 transition-colors hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
            >
              {offer.label}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
