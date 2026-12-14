// URLs de descarga del ejecutable, configurables por despliegue (S13 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Se leen como literales `process.env.NEXT_PUBLIC_*` para que Next las inline
// en el build. Cuando T11 publique el bucket, apuntan a la ruta del backend
// (`/api/desktop/download/*`), que a su vez resuelve LAN o CDN.

import type { InstallerUrls } from "./installer-offers.ts";

export const INSTALLER_URLS: InstallerUrls = {
  windows: process.env.NEXT_PUBLIC_DESKTOP_WINDOWS_URL,
  linux: process.env.NEXT_PUBLIC_DESKTOP_LINUX_URL,
  deb: process.env.NEXT_PUBLIC_DESKTOP_DEB_URL,
};
