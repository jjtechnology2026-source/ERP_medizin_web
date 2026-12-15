# Reglas para agentes — ERP Medizin (web y escritorio, un solo código)

Este repositorio produce **dos artefactos desde el mismo código**:

- la **web** (Next.js, desplegada en Railway), y
- el **ejecutable de escritorio** Mara POS (shell Tauri v2 + sidecar Next standalone + base SQLite local).

No son dos apps ni dos ramas: es un solo codebase y lo que cambia es la capacidad activada en cada build.

## Reglas que no se rompen

1. **La plataforma la decide el build, nunca el WebView.** Se lee de `NEXT_PUBLIC_BUILD_TARGET` (en escritorio vale `desktop`). Fuente única de verdad: `modules/offline/lib/platform.ts` y `modules/offline/lib/capabilities.ts`. Nunca detectar escritorio mirando `window.__TAURI__` ni el user-agent: un navegador con `__TAURI__` inyectado sigue siendo web (caso G3).
2. **No duplicar código ni crear una carpeta/app "para escritorio".** Si algo tiene que existir en las dos plataformas, va en el módulo compartido y se comporta distinto según `CAPABILITIES`.
3. **La web no se entera del modo offline.** En web (`CAPABILITIES.offline === false`): los componentes de `modules/offline/components/*` devuelven `null`, no se registran listeners de sync/sonda, no se importa `node:sqlite` ni `mqtt` (imports dinámicos solo en el camino de escritorio), y no aparece ningún modal de escritorio, bandeja, indicador offline ni banner de service worker. Caso S9/G1.
4. **Rutas:** `app/api/proxy/route.ts` no se toca (es la web). El escritorio entra por `app/api/offline/route.ts` y sus rutas locales reservadas viven en `modules/offline/lib/gate.ts` (`/offline/*`). Todo lo que se agregue como ruta local necesita su llamador de producción (UI o servicio), su test y su entrada en el snapshot si la UI lo muestra.
5. **Secretos y URLs por entorno.** Nada de credenciales ni `.env*` en el repo. Las URLs de descarga, del updater y de R2 se leen de variables de entorno (en la web, las `NEXT_PUBLIC_DESKTOP_*` se pasan desde el servidor porque Next no siempre las inlinea en el bundle cliente).
6. **Tocar código compartido obliga a mirar las dos plataformas.** Si cambiás algo que usan web y escritorio: corré `NEXT_PUBLIC_BUILD_TARGET=desktop npx next build` y `npx next build` (web), además de los tests, y confirmá que la web no cambió de comportamiento (S9) y que el escritorio sigue compilando (`cd src-tauri && cargo check`).
7. **Tests con `TMPDIR=/var/tmp`** (el `/tmp` de la máquina se llena). Los scripts están en `package.json`: `test:offline*`, `test:desktop-config`. Antes de pushear: `npx tsc --noEmit` limpio.
8. **Build y release de escritorio:** `scripts/build-desktop.sh` (Next desktop → sidecar en `src-tauri/sidecar/` → `tauri build`; en Linux usa `cargo-xwin` para `x86_64-pc-windows-msvc`). Release: `scripts/release-desktop.sh <version>` (bump, NSIS, firma minisign obligatoria, subida a R2 del instalador y de `latest.json`/`updater.json`). El bucket del instalador es propio: no mezclar con el R2 de PDFs del backend.
9. **Secreto del updater:** la pubkey va en `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`); la clave privada no entra al repo. El ancla del lease (<code>MARA_POS_LEASE_PUBKEY</code> o `lease-pubkey.txt` junto a `pos.db`) se configura en el build/instalador.
10. **La base local se escribe solo desde el sidecar** (SQLite vía `node:sqlite`, WAL + `synchronous=FULL`). El WebView nunca abre la base: habla con el sidecar por `/api/offline`.

## Dónde está cada cosa

| Tema | Archivo |
| --- | --- |
| Diseño y decisiones del modo offline | `docs/planificacion-modo-offline-desktop.md` |
| Specs S1-S28, tareas y matriz de casos borde | `odd/tasks/pos-offline-desktop.md` |
| Runbook de operación | `docs/pos-offline-operacion.md` |
| Build de escritorio (Tauri, sidecar, iconos) | `docs/desktop-build.md` |
| Deudas abiertas y estado de entrega | `docs/handoff-pos-offline.md` |
| Capacidades y rutas | `modules/offline/lib/platform.ts`, `modules/offline/lib/capabilities.ts`, `modules/offline/lib/gate.ts` |
| Shell de escritorio | `src-tauri/` |

## Antipatrones que ya causaron incidentes

- Leer `process.env.NEXT_PUBLIC_*` en un componente cliente y confiar en que Next lo inlinea: en producción quedó sin valor. Para configuración de la web, leerla en el servidor y bajarla como prop.
- Mostrar algo de escritorio en la web sin guardar por `CAPABILITIES.offline`.
- Agregar una ruta local sin su llamador de producción (quedó un conteo que el cajero no podía saldar).
- Publicar un release con el árbol sucio (el instalador no coincide con ningún commit).
