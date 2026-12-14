// Unico punto donde se leen las senales de plataforma (S1, S9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// `NEXT_PUBLIC_BUILD_TARGET` es el origen de verdad: lo fija el build de
// escritorio. Los globals de Tauri se leen solo para diagnostico y NUNCA
// habilitan nada (caso G3: un navegador con `__TAURI__` inyectado sigue siendo
// web).

import { resolveCapabilities, type Capabilities } from "./capabilities.ts";

function hasTauriGlobals(): boolean {
  if (typeof window === "undefined") return false;
  return "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
}

export const CAPABILITIES: Capabilities = resolveCapabilities({
  buildTarget: process.env.NEXT_PUBLIC_BUILD_TARGET,
  offlineRequested:
    process.env.NEXT_PUBLIC_OFFLINE_ENABLED === "0" ? false : undefined,
  tauriGlobals: hasTauriGlobals(),
});
