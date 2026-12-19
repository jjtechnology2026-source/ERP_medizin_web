// Version de la aplicacion y `min_app_version` del lease (S28 / caso F6 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El backend firma `min_app_version` dentro del lease: es el contrato minimo que
// esta terminal tiene que cumplir para seguir operando. Si la aplicacion es
// anterior, la terminal se corta con un mensaje explicito ("actualiza la
// aplicación") en vez de vender con un contrato viejo.
//
// DE DONDE SALE LA VERSION: la exporta el lanzador de escritorio como
// `MARA_POS_APP_VERSION` (el `productVersion` de `tauri.conf.json`). Si no esta
// (desarrollo, sidecar suelto), se lee el `version` de `src-tauri/tauri.conf.json`
// desde la raiz del repo. Si ninguna esta disponible no se compara: no se bloquea
// a ciegas a un cajero por un dato que falta.
//
// El modulo es PURO: no lee `process.env` ni el disco por su cuenta; recibe el
// entorno y el lector de archivos (con los defaults reales fuera de las pruebas).

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Variable de entorno que el lanzador exporta al sidecar con la version de la app. */
export const APP_VERSION_ENV = "MARA_POS_APP_VERSION";

/** Config de Tauri, relativa a la raiz del repo, de donde sale el `productVersion`. */
export const TAURI_CONF_RELATIVE_PATH = join("src-tauri", "tauri.conf.json");

/** Codigo del corte por version minima (F6). */
export const APP_UPDATE_REQUIRED_CODE = "APP_UPDATE_REQUIRED";

export interface VersionParts {
  major: number;
  minor: number;
  patch: number;
  /** Identificadores de prerelease separados por punto; vacio en una version final. */
  prerelease: string[];
}

/**
 * Bloqueo por version minima: lo que la UI y el portero del lease muestran cuando
 * la terminal quedo vieja para el contrato del backend.
 */
export interface AppVersionBlock {
  code: typeof APP_UPDATE_REQUIRED_CODE;
  requiredVersion: string;
  currentVersion: string;
  message: string;
}

/** Semver `X.Y.Z` con `v` opcional, prerelease y build (el build se ignora). */
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parsea una version semver. Devuelve `null` si no tiene los tres numeros. */
export function parseVersion(raw: unknown): VersionParts | null {
  if (typeof raw !== "string") {
    return null;
  }

  const match = VERSION_RE.exec(raw.trim());

  if (match === null) {
    return null;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

/**
 * Compara dos versiones. Devuelve `-1`, `0` o `1`; `null` si alguna no es
 * semver legible (no se inventa un orden).
 */
export function compareVersions(a: string, b: string): number | null {
  const izquierda = parseVersion(a);
  const derecha = parseVersion(b);

  if (izquierda === null || derecha === null) {
    return null;
  }

  for (const campo of ["major", "minor", "patch"] as const) {
    if (izquierda[campo] !== derecha[campo]) {
      return izquierda[campo] < derecha[campo] ? -1 : 1;
    }
  }

  return comparePrerelease(izquierda.prerelease, derecha.prerelease);
}

/** Regla semver 11: una version final es mayor que su prerelease. */
function comparePrerelease(izquierda: string[], derecha: string[]): number {
  if (izquierda.length === 0 && derecha.length === 0) {
    return 0;
  }

  if (izquierda.length === 0) {
    return 1;
  }

  if (derecha.length === 0) {
    return -1;
  }

  const largo = Math.max(izquierda.length, derecha.length);

  for (let i = 0; i < largo; i += 1) {
    const a = izquierda[i];
    const b = derecha[i];

    if (a === undefined) {
      return -1;
    }

    if (b === undefined) {
      return 1;
    }

    if (a === b) {
      continue;
    }

    const aNumerico = /^\d+$/.test(a);
    const bNumerico = /^\d+$/.test(b);

    if (aNumerico && bNumerico) {
      return Number(a) < Number(b) ? -1 : 1;
    }

    // Identificador numerico tiene prioridad menor que uno alfanumerico.
    if (aNumerico !== bNumerico) {
      return aNumerico ? -1 : 1;
    }

    return a < b ? -1 : 1;
  }

  return 0;
}

/**
 * ¿La aplicacion es anterior al minimo que exige el lease?
 *
 * Un minimo ausente, vacio o ilegible NO restringe: es un dato del backend, no
 * una decision del cajero, y bloquear por un campo roto dejaria la farmacia sin
 * vender. Sin version de la app resoluble tampoco se puede comparar.
 */
export function isAppBelowMinimum(
  appVersion: string | null | undefined,
  minAppVersion: string | null | undefined,
): boolean {
  if (typeof minAppVersion !== "string" || minAppVersion.trim() === "") {
    return false;
  }

  if (typeof appVersion !== "string" || appVersion.trim() === "") {
    return false;
  }

  const orden = compareVersions(appVersion, minAppVersion);

  return orden !== null && orden < 0;
}

/**
 * Bloqueo por version minima, o `null` si la terminal cumple el contrato.
 *
 * El mensaje le dice al cajero QUE version tiene, CUAL exige el servidor y COMO
 * salir (instalar la actualizacion desde el instalador de Mara POS).
 */
export function appVersionBlock(
  requiredRaw: unknown,
  currentVersion: string | null | undefined,
): AppVersionBlock | null {
  const required = typeof requiredRaw === "string" ? requiredRaw.trim() : "";
  const current = typeof currentVersion === "string" ? currentVersion.trim() : "";

  if (required === "" || current === "") {
    return null;
  }

  if (!isAppBelowMinimum(current, required)) {
    return null;
  }

  return {
    code: APP_UPDATE_REQUIRED_CODE,
    requiredVersion: required,
    currentVersion: current,
    message:
      `Actualiza la aplicación: esta terminal tiene la versión ${current} y el servidor exige ` +
      `como mínimo la ${required}. No se puede vender sin internet hasta actualizar: instala la ` +
      "nueva versión de Mara POS desde el instalador (o espera la actualización automática) y " +
      "vuelve a abrir la caja.",
  };
}

export interface AppVersionDeps {
  /** Entorno del que sale `MARA_POS_APP_VERSION` (por defecto `process.env`). */
  env?: Record<string, string | undefined>;
  /** Carpeta desde la que se busca `src-tauri/tauri.conf.json` (por defecto el cwd). */
  cwd?: string;
  /** Lector de archivos inyectable para pruebas. */
  readFile?: (path: string) => string | null;
}

function readFileText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Version de la aplicacion en runtime: primero el entorno del lanzador, despues
 * el `version` de `tauri.conf.json`. `null` si no hay ninguna legible.
 */
export function resolveAppVersion(deps: AppVersionDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const delEntorno = typeof env[APP_VERSION_ENV] === "string" ? env[APP_VERSION_ENV].trim() : "";

  if (delEntorno !== "") {
    return delEntorno;
  }

  const cwd = deps.cwd ?? process.cwd();
  const lector = deps.readFile ?? readFileText;
  const conf = lector(join(cwd, TAURI_CONF_RELATIVE_PATH));

  if (conf === null || conf.trim() === "") {
    return null;
  }

  try {
    const json = JSON.parse(conf) as { version?: unknown };
    const version = typeof json.version === "string" ? json.version.trim() : "";

    return version === "" ? null : version;
  } catch {
    return null;
  }
}
