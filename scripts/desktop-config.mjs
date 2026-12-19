#!/usr/bin/env node
// Genera la configuracion del updater nativo en `src-tauri/tauri.conf.json`
// (T11 de `odd/tasks/pos-offline-desktop.md`, S14).
//
// Entorno:
//   DESKTOP_UPDATE_BASE_URL  base publica o LAN del updater. Se normaliza a
//                            `<base>/desktop/updater.json` (si ya termina en
//                            `.json` se usa tal cual). Ej: https://updates.marapos.com
//   TAURI_UPDATER_PUBKEY     pubkey minisign (contenido completo del `.pub`).
//                            Si falta, se conserva la que ya tenga el archivo.
//
// Modo release (cualquiera de estas senales):
//   --release, DESKTOP_RELEASE=1, TAURI_SIGNING_PRIVATE_KEY no vacia o
//   TAURI_ENV_DEBUG=false (build de release de Tauri).
// En release, una pubkey placeholder o vacia aborta con error y NO se escribe
// nada: un ejecutable firmado con una clave de mentira no puede actualizarse.
//
// `dangerousInsecureTransportProtocol` se activa SOLO si el endpoint generado
// es http:// (backend de la LAN sin TLS). Se documenta el riesgo en
// `docs/desktop-build.md`; con https queda en false.
//
// Idempotente: si el resultado serializado es igual al archivo actual, no lo
// reescribe. Uso:
//   node scripts/desktop-config.mjs [--config <ruta>] [--release]

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG = resolve(SCRIPT_DIR, "..", "src-tauri", "tauri.conf.json");

function parseArgs(argv) {
  const args = { configPath: DEFAULT_CONFIG, release: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--release") {
      args.release = true;
    } else if (arg === "--config") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--config necesita una ruta");
      }
      args.configPath = resolve(value);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`opcion desconocida: ${arg} (ver --help)`);
    }
  }
  return args;
}

function isReleaseBuild(args) {
  if (args.release) return true;
  if (process.env.DESKTOP_RELEASE === "1" || process.env.DESKTOP_RELEASE === "true") return true;
  if ((process.env.TAURI_SIGNING_PRIVATE_KEY ?? "").trim() !== "") return true;
  if (process.env.TAURI_ENV_DEBUG === "false") return true;
  return false;
}

/**
 * Una pubkey placeholder no es una clave minisign valida. Se detectan los
 * marcadores que cualquiera deja al copiar la plantilla.
 */
export function isPlaceholderPubkey(value) {
  const key = (value ?? "").trim();
  if (key === "") return true;
  return /placeholder|changeme|change[_-]?me|replace[_-]?me|your[_-]?pubkey|tu[_-]?pubkey/i.test(key);
}

function normalizeEndpoint(rawBase) {
  const base = rawBase.trim().replace(/\/+$/, "");
  if (base === "") return "";
  if (/\.json$/i.test(base)) return base;
  return `${base}/desktop/updater.json`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Uso: node scripts/desktop-config.mjs [--config <ruta>] [--release]\n" +
        "Entorno: DESKTOP_UPDATE_BASE_URL, TAURI_UPDATER_PUBKEY\n" +
        "En release exige una pubkey real (no placeholder).",
    );
    return 0;
  }

  let raw;
  try {
    raw = readFileSync(args.configPath, "utf8");
  } catch (error) {
    console.error(`ERROR: no se pudo leer ${args.configPath}: ${error.message}`);
    return 1;
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    console.error(`ERROR: ${args.configPath} no es JSON valido: ${error.message}`);
    return 1;
  }

  if (!config.plugins || typeof config.plugins !== "object") config.plugins = {};
  if (!config.plugins.updater || typeof config.plugins.updater !== "object") {
    config.plugins.updater = {};
  }
  const updater = config.plugins.updater;

  const baseUrl = (process.env.DESKTOP_UPDATE_BASE_URL ?? "").trim();
  if (baseUrl !== "") {
    const endpoint = normalizeEndpoint(baseUrl);
    const endpoints = [endpoint];
    updater.endpoints = endpoints;
    const needsInsecure = endpoint.toLowerCase().startsWith("http://");
    updater.dangerousInsecureTransportProtocol = needsInsecure;
    if (needsInsecure) {
      console.log(
        "AVISO: endpoint http:// detectado; dangerousInsecureTransportProtocol=true (solo seguro en la LAN de la farmacia).",
      );
    }
  }

  const envPubkey = (process.env.TAURI_UPDATER_PUBKEY ?? "").trim();
  if (envPubkey !== "") {
    updater.pubkey = envPubkey;
  }

  const release = isReleaseBuild(args);
  const pubkey = typeof updater.pubkey === "string" ? updater.pubkey : "";

  if (release && isPlaceholderPubkey(pubkey)) {
    console.error(
      "ERROR: build de release con pubkey placeholder (o vacia) en " +
        `${args.configPath}. Genera la clave con ` +
        "`npx tauri signer generate -w ~/.tauri/mara.key` y exporta " +
        "TAURI_UPDATER_PUBKEY con el contenido de ~/.tauri/mara.key.pub. " +
        "Un updater firmado con una clave placeholder no sirve en produccion.",
    );
    return 1;
  }
  if (!release && isPlaceholderPubkey(pubkey)) {
    console.warn(
      "AVISO: pubkey placeholder en tauri.conf.json (permitido fuera de release; completa TAURI_UPDATER_PUBKEY antes de publicar).",
    );
  }

  const next = JSON.stringify(config, null, 2) + "\n";
  if (next === raw) {
    console.log(`desktop-config: sin cambios (${args.configPath})`);
    return 0;
  }

  writeFileSync(args.configPath, next);
  console.log(`desktop-config: actualizado ${args.configPath}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}
