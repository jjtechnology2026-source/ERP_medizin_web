// Capacidades por plataforma (S1, S9 / casos G1-G4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Web y desktop son el MISMO codigo: lo unico que cambia es lo que se activa.
// La plataforma la decide el build (`NEXT_PUBLIC_BUILD_TARGET`), nunca el
// WebView. Que existan los globals de Tauri en `window` no habilita nada: si un
// navegador los tiene inyectados a mano, sigue siendo web (caso G3). El modo
// offline real lo decide el sidecar, no la pagina.
//
// Este archivo es puro a proposito: recibe senales y devuelve capacidades, sin
// leer `process.env` ni `window`. Asi se puede probar sin navegador.

export type BuildTarget = "web" | "desktop";
export type Runtime = "web" | "desktop";

export interface BuildSignals {
  /** `NEXT_PUBLIC_BUILD_TARGET`: el unico origen de verdad de la plataforma. */
  buildTarget?: string | null;
  /** Permite un build desktop sin modo offline. Por defecto, desktop = offline. */
  offlineRequested?: boolean;
  /** `__TAURI_INTERNALS__`/`__TAURI__` presentes. Solo diagnostico, nunca habilita. */
  tauriGlobals?: boolean;
}

export interface Capabilities {
  buildTarget: BuildTarget;
  runtime: Runtime;
  /** Venta/inventario/caja siguen operando sin internet contra la base local. */
  offline: boolean;
  /** Cola de operaciones pendientes de sincronizar. */
  outbox: boolean;
  /** Libro local de movimientos del turno (base del arqueo). */
  localLedger: boolean;
  /** Modales propios del ejecutable (updater, avisos de escritorio). */
  desktopModals: boolean;
  /** Actualizacion nativa firmada contra el bucket. */
  nativeUpdater: boolean;
  /** Banner de service worker: solo tiene sentido en la web. */
  serviceWorkerBanner: boolean;
  diagnostics: {
    /** Habia globals de Tauri pero la plataforma es web: se ignoraron. */
    tauriGlobalsIgnored: boolean;
  };
}

const DESKTOP_TARGET = "desktop";

/**
 * Normaliza el target del build. Solo el literal exacto `desktop` habilita el
 * modo escritorio: cualquier otra cosa (ausente, vacio, `Desktop`, `desktop `,
 * `prod`, basura) cae en `web`. El modo offline es el que nunca se activa por
 * accidente, asi que no se toleran espacios ni mayusculas.
 */
export function normalizeBuildTarget(raw: unknown): BuildTarget {
  return raw === DESKTOP_TARGET ? "desktop" : "web";
}

export function resolveCapabilities(signals: BuildSignals = {}): Capabilities {
  const buildTarget = normalizeBuildTarget(signals.buildTarget);
  const isDesktop = buildTarget === "desktop";
  const offline = isDesktop && signals.offlineRequested !== false;

  return {
    buildTarget,
    runtime: buildTarget,
    offline,
    outbox: offline,
    localLedger: offline,
    desktopModals: isDesktop,
    nativeUpdater: isDesktop,
    serviceWorkerBanner: !isDesktop,
    diagnostics: {
      tauriGlobalsIgnored: signals.tauriGlobals === true && !isDesktop,
    },
  };
}
