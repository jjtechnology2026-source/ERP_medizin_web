import LoginForm from "@/modules/auth";

// Las URLs de descarga se leen en el servidor en cada request: en Railway se
// configuran como variables del servicio y no hace falta recompilar para
// cambiarlas (los NEXT_PUBLIC_* no siempre quedan inline en el bundle cliente).
export const dynamic = "force-dynamic";

export default function LoginPage() {
  const desktopUrls = {
    windows: process.env.NEXT_PUBLIC_DESKTOP_WINDOWS_URL ?? null,
    linux: process.env.NEXT_PUBLIC_DESKTOP_LINUX_URL ?? null,
    deb: process.env.NEXT_PUBLIC_DESKTOP_DEB_URL ?? null,
  };

  return <LoginForm desktopUrls={desktopUrls} />;
}
