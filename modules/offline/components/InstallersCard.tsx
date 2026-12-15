// Descarga del instalador debajo del login (S13 de
// `odd/tasks/pos-offline-desktop.md`).
//
// En la web se ofrece el ejecutable; en el ejecutable no se renderiza nada
// (ya esta instalado y no se descarga a si mismo). Sin URLs configuradas
// tampoco se muestra: nunca un boton roto.

import { resolveInstallerOffers } from "../lib/installer-offers.ts";
import { INSTALLER_URLS } from "../lib/installer-config.ts";
import { CAPABILITIES } from "../lib/platform.ts";

export interface InstallersCardUrls {
  windows?: string | null;
  linux?: string | null;
  deb?: string | null;
}

export default function InstallersCard({ urls }: { urls?: InstallersCardUrls } = {}) {
  // Si la pagina pasa las URLs leidas en el servidor, mandan esas; si no, las
  // del build (INSTALLER_URLS). Sin URLs no se renderiza nada.
  const offers = resolveInstallerOffers(CAPABILITIES, urls ?? INSTALLER_URLS);
  if (offers.length === 0) return null;

  return (
    <div className="relative z-10 mt-6 w-full max-w-xl px-2 text-center">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
        Instala Mara POS en tu computadora
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        {offers.map((offer) => (
          <a
            key={offer.id}
            href={offer.url}
            className="rounded-full border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:text-slate-900"
          >
            {offer.label}
          </a>
        ))}
      </div>
    </div>
  );
}
