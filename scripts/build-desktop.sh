#!/usr/bin/env bash
#
# Build de escritorio de Mara POS (T11 de `odd/tasks/pos-offline-desktop.md`).
#
# En una sola pasada:
#   1. compila Next con `NEXT_PUBLIC_BUILD_TARGET=desktop`;
#   2. copia `.next/standalone`, `.next/static` y `public` a `src-tauri/sidecar/`;
#   3. escribe el contrato de arranque del sidecar en
#      `src-tauri/sidecar/launcher-config.json` (sin `.env` y sin secretos);
#   4. sincroniza la config del updater (`scripts/desktop-config.mjs`);
#   5. llama a `tauri build`.
#
# Uso:
#   scripts/build-desktop.sh                 # todo
#   scripts/build-desktop.sh --skip-next     # reutiliza .next ya compilado
#   scripts/build-desktop.sh --skip-tauri    # solo prepara el sidecar (lo usa
#                                            # `beforeBuildCommand` de Tauri)
#
# `beforeBuildCommand` invoca este script con `--skip-tauri`. Cuando el build
# completo lanza `tauri build`, exporta `MARA_POS_SIDECAR_READY=1` para que ese
# hook no vuelva a correr Next ni a copiar el sidecar (evita recursion y doble
# compilacion).
#
# Requisitos: pnpm + Node 22, rustup/cargo, `@tauri-apps/cli` (local o npx) y,
# en Linux, `cargo-xwin` para el target x86_64-pc-windows-msvc. Detalle en
# `docs/desktop-build.md`.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

SIDECAR_DIR="src-tauri/sidecar"
CONF="src-tauri/tauri.conf.json"
SKIP_NEXT=false
SKIP_TAURI=false

log() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '3,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)    usage ;;
    --skip-next)  SKIP_NEXT=true ;;
    --skip-tauri) SKIP_TAURI=true ;;
    *)            die "opcion desconocida: $1 (ver --help)" ;;
  esac
  shift
done

# Hook `beforeBuildCommand`: el build completo ya preparo el sidecar.
if [ "${MARA_POS_SIDECAR_READY:-0}" = "1" ]; then
  log "sidecar ya preparado por scripts/build-desktop.sh; se omite el hook beforeBuildCommand"
  exit 0
fi

command -v node >/dev/null || die "falta node (20.9+ / 22 LTS)"

# --------------------------------------------------------------- 1. Next build
if [ "$SKIP_NEXT" = false ]; then
  command -v pnpm >/dev/null || die "falta pnpm (corepack enable / instala pnpm)"
  log "== Compilando Next en modo desktop (NEXT_PUBLIC_BUILD_TARGET=desktop) =="
  NEXT_PUBLIC_BUILD_TARGET=desktop pnpm run build
else
  log "== --skip-next: se reutiliza la salida existente de .next =="
fi

# Next anida la salida bajo la ruta del monorepo cuando el tracing root no es este
# repo: el server.js puede estar en la raiz o en un subdirectorio.
STANDALONE_ROOT=".next/standalone"
if [ ! -f "$STANDALONE_ROOT/server.js" ]; then
  FOUND_SERVER="$(find "$STANDALONE_ROOT" -maxdepth 6 -name server.js -type f 2>/dev/null | head -1 || true)"
  [ -n "$FOUND_SERVER" ] || die "falta server.js en .next/standalone: corre el build de Next (sin --skip-next)"
  STANDALONE_ROOT="$(dirname "$FOUND_SERVER")"
  log "AVISO: server.js anidado en $STANDALONE_ROOT (revisa outputFileTracingRoot)"
fi
[ -d ".next/static" ] || die "falta .next/static: corre el build de Next (sin --skip-next)"
[ -d "public" ] || die "falta el directorio public/"

# ------------------------------------------------------------- 2. Copiar sidecar
log "== Copiando sidecar Next standalone a $SIDECAR_DIR =="
# Verja barata: el rm -rf solo puede apuntar al directorio de build esperado.
case "$SIDECAR_DIR" in
  src-tauri/sidecar) ;;
  *) die "ruta de sidecar inesperada: $SIDECAR_DIR" ;;
esac
rm -rf -- "$SIDECAR_DIR"
mkdir -p "$SIDECAR_DIR"

# `server.js`, node_modules trazados y chunks del servidor de Next standalone.
cp -R "$STANDALONE_ROOT/." "$SIDECAR_DIR/"
# Assets estaticos y publicos que Next standalone no copia por si solo.
mkdir -p "$SIDECAR_DIR/.next"
cp -R .next/static "$SIDECAR_DIR/.next/static"
cp -R public "$SIDECAR_DIR/public"

# Tauri recorre `sidecar/` para empaquetarlo como recurso y muere si encuentra un
# symlink roto: pnpm deja enlaces colgados en node_modules/.pnpm y no hacen falta
# en runtime. Se limpian antes de empaquetar.
find "$SIDECAR_DIR" -xtype l -delete 2>/dev/null || true

# Sin secretos en el bundle: ningun .env* viaja dentro del sidecar.
find "$SIDECAR_DIR" -maxdepth 3 -type f -name '.env*' -delete

# ------------------------------------------- 2b. Runtime de Node (Windows)
# El shell lanza el sidecar con `node --experimental-sqlite server.js`. Sin Node
# instalado en la caja la app no arranca (el .exe no muestra ventana), y el
# instalador tiene que bastar por si solo: se empaqueta `node.exe` al lado del
# sidecar (Rust lo prefiere antes del PATH). Version y sha256 fijas; la descarga
# se cachea para no bajarla en cada build.
NODE_WIN_VERSION="22.24.0"
NODE_WIN_ZIP="node-v${NODE_WIN_VERSION}-win-x64.zip"
NODE_WIN_SHA256="4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"
NODE_CACHE_DIR=".cache/node-win-x64"
if [ ! -f "$NODE_CACHE_DIR/node.exe" ]; then
  log "== Bajando runtime de Node v${NODE_WIN_VERSION} para Windows =="
  mkdir -p "$NODE_CACHE_DIR"
  curl -fsSL "https://nodejs.org/dist/v${NODE_WIN_VERSION}/${NODE_WIN_ZIP}" -o "$NODE_CACHE_DIR/${NODE_WIN_ZIP}"
  echo "${NODE_WIN_SHA256}  $NODE_CACHE_DIR/${NODE_WIN_ZIP}" | sha256sum -c - >/dev/null || die "sha256 invalido para ${NODE_WIN_ZIP}"
  unzip -o -j "$NODE_CACHE_DIR/${NODE_WIN_ZIP}" "node-v${NODE_WIN_VERSION}-win-x64/node.exe" -d "$NODE_CACHE_DIR" >/dev/null
  rm -f "$NODE_CACHE_DIR/${NODE_WIN_ZIP}"
fi
cp "$NODE_CACHE_DIR/node.exe" "$SIDECAR_DIR/node.exe"
log "== node.exe empaquetado en el sidecar ($(du -h "$SIDECAR_DIR/node.exe" | cut -f1)) =="

# ------------------------------------------- 3. Contrato de arranque del sidecar
log "== Escribiendo contrato de arranque ($SIDECAR_DIR/launcher-config.json) =="
cat > "$SIDECAR_DIR/launcher-config.json" <<'JSON'
{
  "generatedBy": "scripts/build-desktop.sh",
  "note": "Contrato de arranque del sidecar. No contiene secretos ni depende de un .env; Rust exporta estas variables al hijo.",
  "entry": "server.js",
  "nodeFlags": ["--experimental-sqlite"],
  "nodeFlagsNote": "--experimental-strip-types NO hace falta en runtime: Next compila TypeScript a JavaScript en el build.",
  "runtime": {
    "node": "node.exe empaquetado junto al sidecar (lo trae el instalador); MARA_POS_NODE o node del PATH solo como alternativa",
    "hostname": "127.0.0.1",
    "port": "libre, asignado por el shell de Tauri y exportado como PORT"
  },
  "env": {
    "NEXT_PUBLIC_BUILD_TARGET": "desktop",
    "NODE_ENV": "production",
    "PORT": "<puerto libre>",
    "HOSTNAME": "127.0.0.1"
  },
  "offlineDb": {
    "envVar": "OFFLINE_DB_PATH",
    "source": "app_data_dir() de Tauri para el identificador com.mara.pos",
    "windows": "%APPDATA%\\com.mara.pos\\pos.db",
    "linux": "$XDG_DATA_HOME/com.mara.pos/pos.db",
    "survivesUpdateAndUninstall": true
  }
}
JSON

# ------------------------------------------------ 4. Config del updater (T11)
node scripts/desktop-config.mjs
node -e "JSON.parse(require('fs').readFileSync('$CONF', 'utf8'))" \
  || die "$CONF no es JSON valido"
log "config Tauri validada: $CONF"

# --------------------------------------------------------- 5. Tauri build
if [ "$SKIP_TAURI" = true ]; then
  log "== --skip-tauri: sidecar listo; no se compila el binario Tauri =="
  exit 0
fi

command -v cargo >/dev/null || die "falta cargo/rustup: instala Rust (ver docs/desktop-build.md)"
command -v npx >/dev/null || die "falta npx (node)"

TAURI_ARGS=()
TARGET_SUBDIR="release"
BUILD_LABEL="host"
if [ "$(uname -s)" = "Linux" ]; then
  command -v rustup >/dev/null || die "falta rustup"
  command -v cargo-xwin >/dev/null || die "falta cargo-xwin (cargo install cargo-xwin; ver docs/desktop-build.md)"
  rustup target add x86_64-pc-windows-msvc >/dev/null 2>&1 || true
  eval "$(cd src-tauri && cargo xwin env --target x86_64-pc-windows-msvc)"
  TAURI_ARGS+=(--target x86_64-pc-windows-msvc)
  TARGET_SUBDIR="x86_64-pc-windows-msvc/release"
  BUILD_LABEL="x86_64-pc-windows-msvc (cargo-xwin)"
fi

if [ -x node_modules/.bin/tauri ]; then
  TAURI_BIN=(node_modules/.bin/tauri)
else
  TAURI_BIN=(npx --yes @tauri-apps/cli)
fi

log "== Compilando aplicacion Tauri ($BUILD_LABEL) =="
MARA_POS_SIDECAR_READY=1 "${TAURI_BIN[@]}" build "${TAURI_ARGS[@]}"

log ""
log "Listo. Instaladores en src-tauri/target/$TARGET_SUBDIR/bundle/nsis/"
