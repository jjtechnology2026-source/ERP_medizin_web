import InstallersCard from "@/modules/offline/components/InstallersCard";

export interface LoginWrapperInstallerUrls {
  windows?: string | null;
  linux?: string | null;
  deb?: string | null;
}

interface LoginWrapperProps {
  children: React.ReactNode;
  installerUrls?: LoginWrapperInstallerUrls;
}

export default function LoginWrapper({ children, installerUrls }: LoginWrapperProps) {
  return (
    // El logo vive arriba en absoluto (48px de padding + logo + 48px). El
    // contenido arranca debajo de ese bloque y se centra con `my-auto`: cuando
    // hay lugar queda centrado como siempre, y cuando el formulario + la
    // descarga no entran en la pantalla, el margen auto se hace cero y la pagina
    // crece hacia abajo en vez de subir por encima del logo.
    <div className="relative flex min-h-screen w-full flex-col items-center overflow-x-hidden bg-white px-4 pb-16 pt-[176px] sm:pb-20 sm:pt-[196px]">
      {/* Fondo de marca (degradado Mara POS) */}
      <div className="absolute top-0 left-0 h-1/2 w-full brand-gradient z-0"></div>

      {/* Header con Logo CENTRADO */}
      <div className="absolute top-0 left-0 w-full p-12 flex justify-center items-center z-20">
        <img src="/mara-logo-light.svg" alt="Mara POS · Agiliza, controla y escala" className="w-[230px] sm:w-[270px] h-auto object-contain" />
      </div>

      {/* Formulario + descarga del ejecutable (solo en la web, nunca desde el
          ejecutable: S13). */}
      {/* Phone: the page adds `p-4`, this wrapper added `px-4` and the card another
          `p-10`, which left the login form 246px of usable width on a 390px
          screen — the first screen anyone sees on a phone (spec S7). Below `sm`
          the wrapper hands its horizontal padding to the card and the card keeps
          24px; from `sm` up the original 40/56px padding is untouched (spec S4). */}
      <div className="relative z-10 my-auto flex w-full max-w-xl flex-col items-center px-0 sm:px-4">
        <div className="w-full bg-white rounded-[3rem] shadow-[0_30px_70px_rgba(0,0,0,0.15)] p-6 border border-gray-100 sm:p-10 md:p-14">{children}</div>

        <InstallersCard urls={installerUrls} />
      </div>

      {/* Versión del sistema */}
      <div className="absolute bottom-4 left-0 w-full text-center z-20">
        <p className="text-[11px] text-slate-400 font-medium">
          Mara POS · v{process.env.NEXT_PUBLIC_APP_VERSION || "1.0.0"}
        </p>
      </div>
    </div>
  );
}
