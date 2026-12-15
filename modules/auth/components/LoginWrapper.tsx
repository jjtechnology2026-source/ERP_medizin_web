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
    <div className="relative flex min-h-screen w-full flex-col items-center overflow-x-hidden bg-white px-4 pb-16 sm:pb-20">
      {/* Fondo de marca (degradado Mara POS) */}
      <div className="absolute top-0 left-0 h-1/2 w-full brand-gradient z-0"></div>

      <div className="relative z-10 flex w-full flex-1 flex-col items-center px-0 sm:px-4">
        {/* Cabecera: logo + descarga del ejecutable, arriba y visible al entrar
            (solo en la web; en el ejecutable no se renderiza nada, S13). */}
        <header className="flex w-full flex-col items-center gap-3 pt-8 sm:pt-10">
          <img
            src="/mara-logo-light.svg"
            alt="Mara POS · Agiliza, controla y escala"
            className="h-auto w-[200px] object-contain sm:w-[240px]"
          />
          <InstallersCard urls={installerUrls} />
        </header>

        {/* Formulario */}
        {/* Phone: the page adds `p-4`, this wrapper added `px-4` and the card another
            `p-10`, which left the login form 246px of usable width on a 390px
            screen — the first screen anyone sees on a phone (spec S7). Below `sm`
            the wrapper hands its horizontal padding to the card and the card keeps
            24px; from `sm` up the original 40/56px padding is untouched (spec S4). */}
        <div className="my-auto flex w-full max-w-xl flex-col items-center py-6">
          <div className="w-full rounded-[3rem] border border-gray-100 bg-white p-6 shadow-[0_30px_70px_rgba(0,0,0,0.15)] sm:p-10 md:p-14">
            {children}
          </div>
        </div>
      </div>

      {/* Versión del sistema */}
      <div className="absolute bottom-4 left-0 z-20 w-full text-center">
        <p className="text-[11px] font-medium text-slate-400">
          Mara POS · v{process.env.NEXT_PUBLIC_APP_VERSION || "1.0.0"}
        </p>
      </div>
    </div>
  );
}
