#!/usr/bin/env bash
#
# Release del ejecutable Mara POS a Cloudflare R2, en una sola pasada.
#
# Equivalente al `scripts/release-desktop.sh` del proyecto restaurante, adaptado
# a este repo: fija la version en `src-tauri/tauri.conf.json` + `Cargo.toml`,
# compila el instalador NSIS de Windows, firma el artefacto del updater con
# minisign, lo sube al bucket y publica los dos manifiestos:
#   - `latest.json`  lo consume la web (version, notas, enlaces de descarga).
#   - `updater.json` lo consume el actualizador nativo de Tauri (formato propio).
#
# Uso:
#   scripts/release-desktop.sh 1.4.0                  # compila, firma y publica
#   scripts/release-desktop.sh 1.4.0 --dry-run        # muestra el plan, no toca nada
#   scripts/release-desktop.sh --skip-build            # publica el artefacto ya compilado
#   scripts/release-desktop.sh 1.4.0 --channel beta    # canal beta
#   scripts/release-desktop.sh --rollback 1.3.2        # republica un manifiesto ya subido
#
# Credenciales: se leen del `.env` de la raiz del repo (ignorado por git). El
# script nunca imprime valores, solo nombres de variables faltantes.
#
#   R2_ACCOUNT_ENDPOINT=https://<cuenta>.r2.cloudflarestorage.com
#   R2_ACCESS_KEY_ID=...
#   R2_SECRET_ACCESS_KEY=...
#   R2_BUCKET=...
#   R2_PUBLIC_BASE_URL=https://descargas.marapos.com   # opcional, para URLs publicas
#   TAURI_SIGNING_PRIVATE_KEY_PATH=~/.tauri/mara.key    # opcional (por defecto ese)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

CONF="src-tauri/tauri.conf.json"
CARGO="src-tauri/Cargo.toml"
ENV_FILE=".env"
DEFAULT_CHANNEL="stable"

VERSION=""
CHANNEL="$DEFAULT_CHANNEL"
DRY_RUN=false
SKIP_BUILD=false
ALLOW_DIRTY=false
FORCE=false
ROLLBACK_VERSION=""

log()  { printf '%s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
warn() { printf 'AVISO: %s\n' "$*" >&2; }

usage() {
  sed -n '3,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
}

# ---------------------------------------------------------------- argumentos
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)      usage ;;
    --dry-run)      DRY_RUN=true ;;
    --skip-build)   SKIP_BUILD=true ;;
    --allow-dirty)  ALLOW_DIRTY=true ;;
    --force)        FORCE=true ;;
    --channel)      CHANNEL="${2:?--channel necesita un valor}"; shift ;;
    --channel=*)    CHANNEL="${1#*=}" ;;
    --rollback)     ROLLBACK_VERSION="${2:?--rollback necesita una version}"; shift ;;
    --rollback=*)   ROLLBACK_VERSION="${1#*=}" ;;
    -*)             die "opcion desconocida: $1 (ver --help)" ;;
    *)              [ -z "$VERSION" ] || die "version duplicada: $1"
                    VERSION="$1" ;;
  esac
  shift
done

case "$CHANNEL" in
  stable|beta) ;;
  *) die "canal invalido: $CHANNEL (stable|beta)" ;;
esac

# --------------------------------------------------------------- prerrequisitos
command -v node >/dev/null || die "falta node"
command -v aws  >/dev/null || die "falta aws cli (pip install awscli / brew install awscli)"
command -v git  >/dev/null || die "falta git"

[ -f "$CONF" ] || die "no existe $CONF: primero hay que crear el shell de escritorio (T11 de odd/tasks/pos-offline-desktop.md)"

# Credenciales: se cargan sin eco y sin imprimir valores. Se leen .env y
# .env.local (mismo orden que Next: lo local pisa lo versionado por ambiente).
CARGO_ALGUN_ENV=false
for env_candidate in "$ENV_FILE" ".env.local"; do
  if [ -f "$env_candidate" ]; then
    CARGO_ALGUN_ENV=true
    set -a
    # shellcheck disable=SC1090
    . "$env_candidate" >/dev/null 2>&1
    set +a
  fi
done
if [ "$CARGO_ALGUN_ENV" = false ]; then
  warn "no hay $ENV_FILE ni .env.local en la raiz: se usan las variables del entorno"
fi

MISSING=()
for var in R2_ACCOUNT_ENDPOINT R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
  [ -n "${!var:-}" ] || MISSING+=("$var")
done
[ ${#MISSING[@]} -eq 0 ] || die "faltan credenciales en $ENV_FILE: ${MISSING[*]}"

export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION=auto

BUCKET="$R2_BUCKET"
ENDPOINT="$R2_ACCOUNT_ENDPOINT"
PUBLIC_BASE="${R2_PUBLIC_BASE_URL:-}"
UPDATE_BASE="${DESKTOP_UPDATE_BASE_URL:-$PUBLIC_BASE}"

s3() { aws s3 "$@" --endpoint-url "$ENDPOINT"; }
run() {
  if [ "$DRY_RUN" = true ]; then
    printf '  [dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# Genera `latest.json` (web) y `updater-tauri.json` (updater nativo) a partir de
# las variables R_* del entorno. La firma se lee del archivo .sig que produce el
# build: es el cuerpo exacto que verifica el actualizador.
write_manifests() { # <dir salida> <version> <notas> <fecha> <sig> <updateUrl> <downloadUrl> <sha> <canal> <size>
  R_VERSION="$2" R_NOTES="$3" R_DATE="$4" R_SIG_FILE="$5" R_UPDATE_URL="$6" \
  R_DOWNLOAD_URL="$7" R_SHA="$8" R_CHANNEL="$9" R_SIZE="${10}" \
  node -e '
    const fs = require("fs");
    const signature = fs.readFileSync(process.env.R_SIG_FILE, "utf8").trim();
    const platform = { signature, url: process.env.R_UPDATE_URL };
    const latest = {
      version: process.env.R_VERSION,
      channel: process.env.R_CHANNEL,
      notes: process.env.R_NOTES,
      pubDate: process.env.R_DATE,
      sha: process.env.R_SHA,
      size: Number(process.env.R_SIZE || 0),
      downloadUrl: process.env.R_DOWNLOAD_URL,
      platforms: { "windows-x86_64": platform },
    };
    const updater = {
      version: process.env.R_VERSION,
      notes: process.env.R_NOTES,
      pub_date: process.env.R_DATE,
      platforms: { "windows-x86_64": platform },
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(latest, null, 2) + "\n");
    fs.writeFileSync(process.argv[2], JSON.stringify(updater, null, 2) + "\n");
  ' "$1/latest.json" "$1/updater-tauri.json"
}

publish_manifests() {
  run s3 cp "$TMP_DIR/updater-tauri.json" "s3://$BUCKET/desktop/updater.json" --cache-control "no-store"
  run s3 cp "$TMP_DIR/updater-tauri.json" "s3://$BUCKET/desktop/channels/$CHANNEL/updater.json" --cache-control "no-store"
  run s3 cp "$TMP_DIR/latest.json" "s3://$BUCKET/desktop/latest.json" --cache-control "no-store"
}

# ------------------------------------------------------------------- rollback
if [ -n "$ROLLBACK_VERSION" ]; then
  KEY_VERSION="desktop/mara-pos-setup-${ROLLBACK_VERSION}.exe"
  KEY_SIG="${KEY_VERSION}.sig"

  if [ "$DRY_RUN" = false ]; then
    s3 ls "s3://$BUCKET/$KEY_VERSION" >/dev/null 2>&1 \
      || die "no esta publicado $KEY_VERSION en el bucket $BUCKET"
    s3 cp "s3://$BUCKET/$KEY_SIG" "$TMP_DIR/rollback.sig" --only-show-errors >/dev/null
  else
    printf '  [dry-run] aws s3 cp s3://%s/%s %s/rollback.sig\n' "$BUCKET" "$KEY_SIG" "$TMP_DIR"
    printf 'firma-simulada-de-%s' "$ROLLBACK_VERSION" > "$TMP_DIR/rollback.sig"
  fi

  VERSIONED_UPDATE_URL="${UPDATE_BASE:+$UPDATE_BASE/desktop/mara-pos-setup-${ROLLBACK_VERSION}.exe}"
  [ -n "$VERSIONED_UPDATE_URL" ] || VERSIONED_UPDATE_URL="/desktop/mara-pos-setup-${ROLLBACK_VERSION}.exe"
  DOWNLOAD_URL="${PUBLIC_BASE:+$PUBLIC_BASE/desktop/mara-pos-setup.exe}"
  [ -n "$DOWNLOAD_URL" ] || DOWNLOAD_URL="/desktop/mara-pos-setup.exe"

  write_manifests "$TMP_DIR" "$ROLLBACK_VERSION" \
    "Rollback a v$ROLLBACK_VERSION desde el canal $CHANNEL" \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$TMP_DIR/rollback.sig" \
    "$VERSIONED_UPDATE_URL" "$DOWNLOAD_URL" "rollback" "$CHANNEL" "0"

  publish_manifests
  log "Rollback publicado: v$ROLLBACK_VERSION en el canal $CHANNEL"
  exit 0
fi

# --------------------------------------------------------------------- version
[ -n "$VERSION" ] || die "falta la version (ej: scripts/release-desktop.sh 1.4.0)"

node -e 'const v=process.argv[1]; if(!/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(v)){console.error("version invalida: "+v);process.exit(1)}' "$VERSION" \
  || die "la version debe ser semver, por ejemplo 1.4.0"

CURRENT_VERSION="$(node -p "require('./$CONF').version")"
SHA="$(git rev-parse --short=7 HEAD)"
SHA_FULL="$(git rev-parse HEAD)"
COMMITS="$(git log -1 --pretty=%s)"

if [ "$ALLOW_DIRTY" = false ] && [ -n "$(git status --porcelain -- src-tauri frontend modules 2>/dev/null)" ]; then
  die "hay cambios sin commitear en src-tauri/frontend/modules: commitea o usa --allow-dirty"
fi

if [ "$VERSION" = "$CURRENT_VERSION" ] && [ "$FORCE" = false ]; then
  die "la version $VERSION ya esta en $CONF: subi el numero o usa --force"
fi

# Una version publicada no se reescribe: rompe las firmas de quien ya la bajo.
if [ "$FORCE" = false ] && [ "$DRY_RUN" = false ]; then
  if s3 ls "s3://$BUCKET/desktop/mara-pos-setup-${VERSION}.exe" >/dev/null 2>&1; then
    die "la version $VERSION ya esta publicada en el bucket: usa otra version (o --force)"
  fi
fi

log "== Release Mara POS v$VERSION (canal $CHANNEL, commit $SHA) =="

if [ "$VERSION" != "$CURRENT_VERSION" ]; then
  if [ "$DRY_RUN" = true ]; then
    log "  [dry-run] fijaria version $VERSION en $CONF y $CARGO"
  else
    node -e "
      const fs = require('fs');
      const p = '$CONF';
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      c.version = '$VERSION';
      fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n');
    "
    sed -i -E "s/^version = \"[^\"]+\"/version = \"$VERSION\"/" "$CARGO"
    log "  version fijada en $CONF y $CARGO"
  fi
fi

# ------------------------------------------------- config del updater (T11)
# Endpoints y pubkey desde DESKTOP_UPDATE_BASE_URL / TAURI_UPDATER_PUBKEY.
# En release, una pubkey placeholder aborta antes de compilar y firmar.
if [ "$DRY_RUN" = true ]; then
  log "  [dry-run] node scripts/desktop-config.mjs --release"
else
  [ -f "scripts/desktop-config.mjs" ] || die "falta scripts/desktop-config.mjs"
  node scripts/desktop-config.mjs --release || die "no se pudo configurar el updater (ver mensaje arriba)"
fi

# ------------------------------------------------------------------- compilar
case "$(uname -s)" in
  Linux)       BUNDLE_DIR="src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis" ;;
  *)           BUNDLE_DIR="src-tauri/target/release/bundle/nsis" ;;
esac

if [ "$SKIP_BUILD" = false ]; then
  command -v rustup >/dev/null || die "falta rustup"
  command -v npx >/dev/null || die "falta npx (node)"

  BUILD_ARGS=(--bundles nsis)
  if [ "$(uname -s)" = "Linux" ]; then
    command -v cargo-xwin >/dev/null || die "falta cargo-xwin (cargo install cargo-xwin)"
    rustup target add x86_64-pc-windows-msvc >/dev/null 2>&1 || true
    eval "$(cd src-tauri && cargo xwin env --target x86_64-pc-windows-msvc)"
    BUILD_ARGS+=(--target x86_64-pc-windows-msvc)
  fi

  KEY_PATH="${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.tauri/mara.key}"
  [ -f "$KEY_PATH" ] || die "falta la clave de firma en $KEY_PATH (generala con: npx tauri signer generate -w $KEY_PATH)"
  export TAURI_SIGNING_PRIVATE_KEY_PATH="$KEY_PATH"
  # Tauri v2 espera el CONTENIDO de la clave, no la ruta.
  export TAURI_SIGNING_PRIVATE_KEY="${TAURI_SIGNING_PRIVATE_KEY:-$(cat "$KEY_PATH")}"
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

  log "  compilando instalador NSIS..."
  if [ "$DRY_RUN" = true ]; then
    log "  [dry-run] npx tauri build ${BUILD_ARGS[*]}"
  else
    npx --no-install tauri build "${BUILD_ARGS[@]}"
  fi
else
  log "  --skip-build: se publica el artefacto existente en $BUNDLE_DIR"
fi

# ------------------------------------------------------------------ artefactos
if [ "$DRY_RUN" = true ]; then
  EXE="$BUNDLE_DIR/Mara POS_${VERSION}_x64-setup.exe"
  printf 'firma-simulada-de-%s' "$VERSION" > "$TMP_DIR/sig.placeholder"
  SIG_FILE="$TMP_DIR/sig.placeholder"
  EXE_SIZE=0
  log "  [dry-run] se usaria $EXE"
else
  EXE="$(ls -t "$BUNDLE_DIR"/*_"${VERSION}"_x64-setup.exe 2>/dev/null | sed -n '1p' || true)"
  [ -n "${EXE:-}" ] || EXE="$(ls -t "$BUNDLE_DIR"/*.exe 2>/dev/null | sed -n '1p' || true)"
  [ -n "${EXE:-}" ] && [ -f "$EXE" ] || die "no se encontro el instalador en $BUNDLE_DIR"
  SIG_FILE="${EXE}.sig"
  [ -f "$SIG_FILE" ] || die "no se genero la firma del updater ($SIG_FILE): revisa createUpdaterArtifacts y la clave de firma"
  EXE_SIZE="$(stat -c %s "$EXE" 2>/dev/null || stat -f %z "$EXE")"
  log "  instalador: $EXE (${EXE_SIZE} bytes)"
fi

[ -n "$UPDATE_BASE" ] || warn "sin R2_PUBLIC_BASE_URL ni DESKTOP_UPDATE_BASE_URL: los manifiestos quedaran con URLs relativas"
DOWNLOAD_URL="${PUBLIC_BASE:+$PUBLIC_BASE/desktop/mara-pos-setup.exe}"
[ -n "$DOWNLOAD_URL" ] || DOWNLOAD_URL="/desktop/mara-pos-setup.exe"
VERSIONED_UPDATE_URL="${UPDATE_BASE:+$UPDATE_BASE/desktop/mara-pos-setup-${VERSION}.exe}"
[ -n "$VERSIONED_UPDATE_URL" ] || VERSIONED_UPDATE_URL="/desktop/mara-pos-setup-${VERSION}.exe"

NOTES="Mara POS v$VERSION — $COMMITS ($SHA)"

# ------------------------------------------------------------------ manifiestos
write_manifests "$TMP_DIR" "$VERSION" "$NOTES" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  "$SIG_FILE" "$VERSIONED_UPDATE_URL" "$DOWNLOAD_URL" "$SHA_FULL" "$CHANNEL" "$EXE_SIZE"

# ------------------------------------------------------------------------ subir
log "  subiendo a R2 (bucket $BUCKET)..."
if [ "$DRY_RUN" = false ]; then
  # Instalador versionado primero: es el que referencian las firmas.
  s3 cp "$EXE" "s3://$BUCKET/desktop/mara-pos-setup-${VERSION}.exe" --only-show-errors >/dev/null
  s3 cp "$SIG_FILE" "s3://$BUCKET/desktop/mara-pos-setup-${VERSION}.exe.sig" --only-show-errors >/dev/null
  # Canonico: lo que baja la web desde el login.
  s3 cp "$EXE" "s3://$BUCKET/desktop/mara-pos-setup.exe" --only-show-errors >/dev/null
  publish_manifests
else
  log "  [dry-run] se subirian mara-pos-setup-${VERSION}.exe (+.sig), mara-pos-setup.exe, updater.json, channels/${CHANNEL}/updater.json y latest.json"
  log "  [dry-run] latest.json:"
  sed 's/^/    /' "$TMP_DIR/latest.json"
  log "  [dry-run] updater.json:"
  sed 's/^/    /' "$TMP_DIR/updater-tauri.json"
fi

log ""
log "Listo: v$VERSION publicada en el bucket $BUCKET bajo desktop/"
log "  actualizador: ${UPDATE_BASE:-<sin base publica>}/desktop/updater.json"
log "  web (login):  $DOWNLOAD_URL"
log ""
log "Falta que el backend sirva el manifiesto (ruta /api/desktop/updater, T11) y"
log "que el build tenga ese endpoint entre los suyos en src-tauri/tauri.conf.json."
