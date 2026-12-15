// Descarga del instalador debajo del login (S13 de
// `odd/tasks/pos-offline-desktop.md`).
//
// En la web se ofrece el ejecutable; en el ejecutable no se renderiza nada
// (ya esta instalado y no se descarga a si mismo). Sin URLs configuradas
// tampoco se muestra: nunca un boton roto.
//
// Visual: una sola tarjeta con la misma superficie que el formulario de al lado
// (blanco, borde suave, sombra amplia), el sistema operativo como icono, el
// boton primario oscuro y los otros sistemas como enlaces secundarios.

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
  windows: <FaWindows size={20} aria-hidden="true" />,
  linux: <FaLinux size={20} aria-hidden="true" />,
  deb: <HiOutlineCube size={20} aria-hidden="true" />,
};

export default function InstallersCard({ urls }: { urls?: InstallersCardUrls } = {}) {
  // Si la pagina pasa las URLs leidas en el servidor, mandan esas; si no, las
  // del build (INSTALLER_URLS). Sin URLs no se renderiza nada.
  const offers = resolveInstallerOffers(CAPABILITIES, urls ?? INSTALLER_URLS);
  if (offers.length === 0) return null;

  // El primero es el que manda (Windows): boton primario; el resto, enlaces.
  const [primary, ...secondary] = offers;

  return (
    <div className="relative z-10 mt-5 w-full max-w-xl px-2">
      <div className="flex flex-col items-stretch gap-3 rounded-[1.75rem] border border-slate-200/80 bg-white/95 p-3.5 shadow-[0_24px_60px_-32px_rgba(15,23,42,0.45)] backdrop-blur sm:flex-row sm:items-center sm:gap-4 sm:p-4">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-slate-900 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)]">
            {OS_ICON[primary.id]}
          </div>

          <div className="min-w-0 flex-1 text-left">
            <p className="truncate text-[13px] font-black leading-tight tracking-tight text-slate-900">
              Mara POS para {OS_NAME[primary.id]}
            </p>
            <p className="mt-0.5 truncate text-[11px] font-medium text-slate-500">
              Instalador oficial · trabaja sin conexión
            </p>
          </div>
        </div>

        <a
          href={primary.url}
          download
          aria-label={primary.label}
          className="inline-flex w-full shrink-0 items-center justify-center gap-1.5 rounded-2xl bg-slate-900 px-4 py-2.5 text-xs font-black text-white shadow-[0_10px_24px_-12px_rgba(15,23,42,0.8)] transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/40 focus-visible:ring-offset-2 active:scale-[0.98] sm:w-auto"
        >
          <HiOutlineDownload size={15} aria-hidden="true" />
          Descargar
        </a>
      </div>

      {secondary.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
          {secondary.map((offer) => (
            <a
              key={offer.id}
              href={offer.url}
              download
              className="text-[11px] font-semibold text-slate-400 underline-offset-4 transition-colors hover:text-slate-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/30 focus-visible:ring-offset-2"
            >
              {offer.label}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
