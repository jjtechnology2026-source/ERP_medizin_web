# Build de escritorio — Mara POS (Tauri v2 + sidecar Next standalone)

Documenta el shell de escritorio de Mara POS (T11 y T15 de
`odd/tasks/pos-offline-desktop.md`, specs S1/S7/S12/S13/S14 y casos F/G). El
plan de arquitectura está en `docs/planificacion-modo-offline-desktop.md` §4,
§4.1, §12 y §15.

## Arquitectura en una pasada

- **Mismo código, distinto target**: `scripts/build-desktop.sh` compila Next con
  `NEXT_PUBLIC_BUILD_TARGET=desktop`. Ese literal es el único origen de verdad
  de la plataforma (`modules/offline/lib/platform.ts` y `capabilities.ts`). El
  WebView nunca decide si está en desktop (caso G3).
- **Sidecar**: el build copia `.next/standalone`, `.next/static` y `public` a
  `src-tauri/sidecar/` (ignorado por git). Tauri lo empaqueta con
  `bundle.resources: ["sidecar/"]`.
- **Arranque**: `src-tauri/src/lib.rs` reserva un puerto libre de loopback,
  lanza `node --experimental-sqlite server.js` con `HOSTNAME=127.0.0.1`,
  `PORT`, `NEXT_PUBLIC_BUILD_TARGET=desktop` y `OFFLINE_DB_PATH`, espera a que
  responda HTTP y abre la ventana `main` en `http://127.0.0.1:<puerto>`. Al
  salir (`RunEvent::Exit`) mata al hijo.
- **Por qué `std::process::Command` y no `tauri-plugin-shell`**: el sidecar no
  se lanza desde el WebView ni recibe argumentos suyos; lo controla Rust. Así
  no se expone `shell:execute` en las capabilities y el contrato de entorno
  queda en un solo archivo auditable.
- **Runtime Node**: `--experimental-strip-types` **no** hace falta en runtime
  porque Next compila TypeScript a JavaScript; `node:sqlite` sí necesita
  `--experimental-sqlite` (Node 22 LTS). El instalador **empaqueta `node.exe`**
  (Node 22.24.0 win-x64, versión y sha256 fijas) dentro de `sidecar/`:
  `scripts/build-desktop.sh` lo baja a `.cache/node-win-x64/` y lo copia al
  sidecar; `lib.rs` busca `MARA_POS_NODE`, luego ese `node.exe` y por último el
  `node` del PATH. Así la caja no depende de un Node instalado. Si el sidecar no
  arranca, el shell muestra un cartel nativo con el motivo en vez de cerrarse en
  silencio (antes el doble clic "no hacía nada").
- **Contrato sin `.env`**: `scripts/build-desktop.sh` escribe
  `src-tauri/sidecar/launcher-config.json` con el contrato de arranque y borra
  cualquier `.env*` que Next haya podido trazar al standalone. No viajan
  secretos en el bundle (§13 del plan).
- **Entorno que exporta el shell al sidecar** (`src-tauri/src/lib.rs`): además de
  `PORT`/`HOSTNAME`/`NODE_ENV`/`OFFLINE_DB_PATH`, exporta
  `NEXTAUTH_SECRET` (secreto aleatorio por instalación, guardado en
  `app_data_dir()/nexauth-secret.txt`; sin él NextAuth responde *"Server error:
  There is a problem with the server configuration"*), `NEXTAUTH_URL` y
  `NEXTAUTH_URL_INTERNAL` = `http://127.0.0.1:<puerto>`, y
  `NEXT_PUBLIC_API_URL` = `MARA_POS_API_URL` del entorno, o la del build, o
  `https://medizins.com` (backend de Medizin).
- **CSP**: `app.security.csp` está en `null` (igual que el proyecto
  restaurante). El WebView carga un origen HTTP local servido por Next; una CSP
  estricta tendría que enumerar scripts inline de Next, WebSockets de HMR y
  llamadas a LAN/fiscal, y rompería el POS sin ganancia real mientras el único
  origen cargado sea el sidecar local. Endurecerla es deuda explícita cuando el
  shell deje de cargar un origen dinámico.

## Dónde vive la base local

`OFFLINE_DB_PATH` lo exporta Rust desde `app_data_dir()` del identificador
`com.mara.pos`, **fuera del bundle** para que sobreviva updates y
reinstalaciones (F3/F4):

| Plataforma | Ruta |
| --- | --- |
| Windows | `%APPDATA%\com.mara.pos\pos.db` (p. ej. `C:\Users\<usuario>\AppData\Roaming\com.mara.pos\pos.db`) |
| Linux | `$XDG_DATA_HOME/com.mara.pos/pos.db` (normalmente `~/.local/share/com.mara.pos/pos.db`) |

Junto a la base viven `pos.db-wal` y `pos.db-shm` (WAL + `synchronous=FULL`).
El log del sidecar se escribe en `app_log_dir()/sidecar.log` (Windows:
`%LOCALAPPDATA%\com.mara.pos\logs\sidecar.log`).

## Iconos (T15, S12)

Los iconos se generan desde `public/mara-icon.svg` (320×320, logo de Mara) con
el CLI oficial:

```bash
npx @tauri-apps/cli icon public/mara-icon.svg
# o: pnpm desktop:icons
```

Genera `src-tauri/icons/{32x32.png,128x128.png,128x128@2x.png,icon.ico,icon.png}`
(más `.icns` y variantes Square/Android/iOS). El `.ico` se usa como icono del
ejecutable y del instalador NSIS (`bundle.windows.nsis.installerIcon` y
`uninstallerIcon`). Los archivos ya están generados en el repo; repetir el
comando solo si cambia el SVG.

## Toolchain (una sola vez)

Requisitos:

- **Node 22 LTS** y **pnpm** (`corepack enable && corepack prepare pnpm@10.33.4 --activate`).
- **Rust + rustup** (edition 2021, `rust-version = 1.77.2`):
  ```bash
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
  rustup default stable
  ```
- **CLI de Tauri** (el script de release usa `npx --no-install tauri`, así que
  conviene tenerlo local):
  ```bash
  pnpm add -D @tauri-apps/cli@^2
  ```
  `scripts/build-desktop.sh` también cae a `npx --yes @tauri-apps/cli` si no
  está instalado localmente.
- **Windows nativo**: Visual Studio Build Tools con C++ y WebView2 (el
  instalador trae el bootstrapper embebido (`embedBootstrapper`) y descarga el runtime si falta).
- **Cross-compile desde Linux a Windows** (lo que usa `scripts/release-desktop.sh`):
  ```bash
  cargo install cargo-xwin
  rustup target add x86_64-pc-windows-msvc
  # NSIS para el instalador:
  sudo apt install nsis lld clang   # provee makensis, lld-link, clang-cl
  ```
- **Publicación**: `aws` CLI (para R2 S3-compatible).

> La **primera** compilación Rust descarga y compila todos los crates de Tauri
> (varios minutos y cientos de MB en `~/.cargo` y `src-tauri/target/`). Las
> siguientes son incrementales. `src-tauri/Cargo.lock` se genera en la primera
> compilación y conviene commitearlo.

## Compilar

```bash
# 1) Configurar updater (placeholders abajo) — opcional en desarrollo:
export DESKTOP_UPDATE_BASE_URL="https://updates.marapos.com"
export TAURI_UPDATER_PUBKEY="$(cat ~/.tauri/mara.key.pub)"

# 2) Build completo (Next desktop + sidecar + Tauri)
scripts/build-desktop.sh
# o: pnpm desktop:build

# Por mitades
scripts/build-desktop.sh --skip-tauri   # solo build Next + sidecar (lo llama beforeBuildCommand)
scripts/build-desktop.sh --skip-next    # reutiliza .next y copia sidecar + compila Tauri
```

`src-tauri/tauri.conf.json` declara:

- `build.beforeBuildCommand`: `bash scripts/build-desktop.sh --skip-tauri` (en
  Windows hace falta bash de Git for Windows o WSL). Cuando el build completo
  ya preparó el sidecar, exporta `MARA_POS_SIDECAR_READY=1` y el hook no repite
  Next.
- `build.frontendDist`: `http://127.0.0.1:4319` (URL declarada de referencia;
  en runtime la ventana usa el puerto libre que elige `lib.rs`).
- `bundle.targets`: `["nsis"]`, `createUpdaterArtifacts: true`,
  `installMode: "currentUser"`, `webviewInstallMode: embedBootstrapper`.
- Instalador en **español** (con inglés de respaldo): `nsis.languages:
  ["Spanish", "English"]`, sin selector; imágenes de marca en el asistente
  (`icons/nsis-header.bmp` 150x57 y `icons/nsis-sidebar.bmp` 164x314, generadas
  con `magick` desde `public/mara-icon.svg` y `public/mara-logo-light.svg`).

Artefactos:

- Linux cross-build: `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`
- Windows host: `src-tauri/target/release/bundle/nsis/`

Instalador esperado: `Mara POS_<version>_x64-setup.exe` (+ `.sig` del updater).

Para inspección sin empaquetar (no lo usa el release):

```bash
npx tauri info
```

## Placeholders que debe completar el usuario

`src-tauri/tauri.conf.json` trae marcadores a propósito:

| Placeholder | Dónde se llena | Cómo |
| --- | --- | --- |
| `PLACEHOLDER_TAURI_UPDATER_PUBKEY` | `plugins.updater.pubkey` | `TAURI_UPDATER_PUBKEY` con el contenido de `~/.tauri/mara.key.pub` (o `node scripts/desktop-config.mjs` sin `--release` solo advierte; en release aborta). |
| `https://updates.marapos.invalid/desktop/updater.json` | `plugins.updater.endpoints` | `DESKTOP_UPDATE_BASE_URL` (se normaliza a `<base>/desktop/updater.json`, o se usa tal cual si ya termina en `.json`). |

`scripts/desktop-config.mjs` (idempotente) reescribe ambos:

```bash
DESKTOP_UPDATE_BASE_URL="https://updates.marapos.com" \
TAURI_UPDATER_PUBKEY="$(cat ~/.tauri/mara.key.pub)" \
node scripts/desktop-config.mjs
```

- **Guarda de release**: con `--release`, `DESKTOP_RELEASE=1`,
  `TAURI_SIGNING_PRIVATE_KEY` presente o `TAURI_ENV_DEBUG=false`, si la pubkey
  resultante es placeholder o está vacía el script **aborta sin escribir**.
- **HTTP en la LAN**: `dangerousInsecureTransportProtocol` se pone en `true`
  automáticamente **solo** si el endpoint normalizado es `http://` (backend de
  la farmacia sin TLS). Con `https://` queda en `false`. Un endpoint `http://`
  es aceptable únicamente dentro de la LAN aislada de la farmacia; no lo use
  sobre internet.

## Firmar (updater minisign)

```bash
npx tauri signer generate -w ~/.tauri/mara.key
# Guarda ~/.tauri/mara.key (privada) y ~/.tauri/mara.key.pub (publica).
export TAURI_UPDATER_PUBKEY="$(cat ~/.tauri/mara.key.pub)"
node scripts/desktop-config.mjs --release   # exige pubkey real

export TAURI_SIGNING_PRIVATE_KEY_PATH="$HOME/.tauri/mara.key"
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/mara.key)"   # Tauri v2 lee el CONTENIDO
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""                  # si la clave tiene passphrase
```

El `.sig` junto al instalador es obligatorio: sin firma el updater nativo
rechaza el paquete. Para evitar SmartScreen conviene además firmar el `.exe`
con Authenticode (certificado de código; deuda pendiente de configuración en
`bundle.windows.certificateThumbprint`).

## Publicar con `scripts/release-desktop.sh`

Credenciales en `.env` de la raíz (ignorado por git; el script nunca las
imprime):

```bash
R2_ACCOUNT_ENDPOINT=https://<cuenta>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=...
R2_PUBLIC_BASE_URL=https://descargas.marapos.com   # opcional
```

Uso:

```bash
scripts/release-desktop.sh 1.0.1                 # bump + build + firma + sube a R2
scripts/release-desktop.sh 1.0.1 --channel beta  # canal beta
scripts/release-desktop.sh 1.0.1 --dry-run       # muestra el plan, no toca nada
scripts/release-desktop.sh --skip-build          # publica un artefacto ya compilado
scripts/release-desktop.sh --rollback 1.0.0      # republica un manifiesto anterior
```

El script fija la versión en `src-tauri/tauri.conf.json` **y**
`src-tauri/Cargo.toml` (mantenerlas sincronizadas), ejecuta
`node scripts/desktop-config.mjs --release` (aborta si la pubkey es
placeholder), compila NSIS, firma y sube
`desktop/mara-pos-setup-<version>.exe`, `.sig`, `mara-pos-setup.exe`,
`latest.json` (web) y `updater.json` (updater nativo, por canal). Bloquea
republicar una versión existente. Requiere `TAURI_SIGNING_PRIVATE_KEY_PATH` o
`~/.tauri/mara.key`.

Endpoint del updater: el proyecto restaurante usa `/api/desktop/updater` con
reescritura a proxy LAN. Este repo todavía no tiene esa ruta de backend; hasta
que exista, apunte `DESKTOP_UPDATE_BASE_URL` a la base pública de R2
(`https://descargas.marapos.com`) o al proxy LAN que sirva
`/desktop/updater.json`.

## Pendientes / límites conocidos del scaffold

- **No compilado en este entorno**: `cargo build`, `cargo check`, `tauri build`
  y `next build` no se ejecutaron (entorno sin presupuesto para el primer build
  de crates). La configuración JSON, scripts y tests de `desktop-config` sí se
  validaron; ver el reporte de T11.
- **Node empaquetado (resuelto en 1.0.1)**: el instalador incluye
  `sidecar/node.exe` (Node 22.24.0 win-x64, ~80 MB sin comprimir; el NSIS queda
  en ~40 MB). Si la descarga de nodejs.org falla, el build aborta en vez de
  armar un instalador que no arranca.
- **Guardas de actualización (F1–F4)**: el shell registra
  `tauri-plugin-updater` + `tauri-plugin-process` y expone `updater:default` /
  `process:default`; diferir el update con turno abierto/outbox pendiente,
  backup antes de migrar y bloquear downgrade por `schema_version` son
  responsabilidad de la UI/sidecar (T3/T10/T11) y todavía no están cableadas
  aquí.
- **F5 (updater caído)**: el WebView debe mostrar `sin_conexion`, nunca
  `al día`; el shell no traga errores del check.
- **`sidecar.log`** crece sin rotación; para soporte alcanza, pero conviene
  rotarlo o mover el sidecar a `tauri-plugin-log` cuando se empaquete Node.
- **Si el proceso de Tauri muere de golpe** (Task Manager), el hijo Node puede
  quedar vivo; no hay Job Object de Windows en este scaffold.
