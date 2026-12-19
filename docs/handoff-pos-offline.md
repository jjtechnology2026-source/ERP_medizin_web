# Traspaso: POS offline de Mara (web + desktop, mismo código)

Documento para retomar el trabajo en una sesión nueva, con el prompt listo para
pegar y el inventario de deudas con archivo, causa y criterio de cierre.

---

## PROMPT PARA LA SESIÓN NUEVA (copiar y pegar)

> Estoy retomando el POS offline de Mara (web + escritorio, mismo código). Ésta es
> la sesión de **caza de bugs potenciales** después de que la parte funcional y los
> arreglos de escritorio quedaran cerrados.
>
> Leé primero `odd/tasks/pos-offline-desktop.md` (specs S1-S28, tareas T1-T33,
> matriz de 63 casos borde, sección **Entrega**), `docs/pos-offline-operacion.md`
> (runbook), `docs/handoff-pos-offline.md` (§ Deudas abiertas y notas de entorno)
> y `AGENTS.md` (reglas del repo: web y escritorio son el mismo código; la
> plataforma la decide el build; la web no se entera del modo offline).
>
> Estado: rama `feat/pos-offline-desktop` (ERP) con la feature completa + merge de
> `origin/master`, pusheada a origin; `feat/pos-offline-backend` en el worktree
> `/home/enzo/medizin/Backend-administrativo-worktrees/pos-offline` (7 commits),
> también pusheada. Última versión publicada en R2: **1.0.12**
> (`maraerp/desktop/`, mismo link del login). Hay una app de escritorio Linux
> compilada localmente y un harness de pruebas que se describe abajo.
>
> **Qué buscar**: bugs potenciales de lógica en el sistema offline que todavía no
> se hayan visto. Los chequeos en vivo ya cubrieron: login (online/offline/A1/A2),
> lease firmado y vencido, tasa congelada y ajuste manual (API/MANUAL), compuertas
> de venta (controlado stock 0, stock 0 con confirmación, crédito, traspaso,
> descuento >10 % con PIN y bloqueo por 3 intentos), intención de venta (B2),
> doble clic, degradación 5xx a cola, conflicto 409 → bandeja → Completar con PIN,
> Sustituir producto con PIN, arqueo, Z en los tres orígenes (máquina fiscal con
> captura, pos80, libro) y su orden antes del cierre, sincronización completa tras
> reconectar, rearme de fila `syncing` tras corte, incidente `rejected_no_stock`
> con conteo de lote, `CIERRE_PENDIENTE` y cierre sin red. Quedan por revisar
> áreas como: concurrencia de requests locales, estados límite del outbox y de
> la cola de Z, combinaciones de arqueo/cierre/Z, TTL del catálogo y refresco en
> vivo, errores de red parciales (respuesta cortada, 429, 408), ventas con muchas
> líneas/montos límite, doble abrir caja, PIN y lease en combinaciones raras,
> recuperación de la base (corrupta/solo lectura) y todo lo que no esté
> explícitamente cubierto por los tests.
>
> **Cómo probar en local (Linux)**: compilá el shell con
> `cd src-tauri && npx tauri build --no-bundle` y ejecutalo con
> `WEBKIT_DISABLE_COMPOSITING_MODE=1 src-tauri/target/release/mara-pos`. El shell
> exporta al sidecar `NEXTAUTH_SECRET` (en `~/.local/share/com.mara.pos/nexauth-secret.txt`),
> `NEXTAUTH_URL`, `NEXT_PUBLIC_API_URL` (`MARA_POS_API_URL` la pisa), `OFFLINE_DB_PATH`,
> `MARA_POS_APP_VERSION` y `MARA_POS_LEASE_PUBKEY`. Para probar el sidecar sin la
> ventana: `cd src-tauri/sidecar && PORT=<p> HOSTNAME=127.0.0.1 NODE_ENV=production
> NEXT_PUBLIC_BUILD_TARGET=desktop OFFLINE_DB_PATH=/var/tmp/<x>/pos.db
> NEXTAUTH_SECRET=<32+> NEXTAUTH_URL=http://127.0.0.1:<p>
> NEXT_PUBLIC_API_URL=https://medizins.com MARA_POS_API_URL=<backend> node --experimental-sqlite server.js`.
> El camino de pruebas que funcionó: un backend simulado en Node que firma leases
> ed25519 (formato de `modules/offline/server/lease-verify.ts`: clave cruda de 32
> bytes base64 y `signature: "ed25519:" + base64`), emite verificador PBKDF2
> (`pbkdf2-sha256$210000$salt$hash`) y responde `insertorder`, `por-cliente`,
> `medications/cursor`, `Rate` (GET y POST), `z-reports`, `arqueos`, `cierre`;
> sesión mintada con `next-auth/jwt` `encode` usando el secreto del sidecar y la
> cookie `next-auth.session-token` (en escritorio la cookie NO es `Secure`).
> Ojo con el backoff del outbox: para forzar reintentos reseteá
> `outbox.next_attempt_at = NULL`.
>
> **Tests**: `TMPDIR=/var/tmp node --experimental-sqlite --experimental-strip-types
> --test modules/offline/lib/*.test.mjs modules/offline/lib/db/*.test.mjs
> modules/offline/lib/repos/*.test.mjs modules/offline/lib/outbox/*.test.mjs
> modules/offline/lib/sync/*.test.mjs modules/offline/server/*.test.mjs` (540
> tests) y `TMPDIR=/var/tmp npx tsc --noEmit`. La suite de la app
> (`test/*.test.mjs`) tiene 9 archivos que necesitan
> `--import ./test/register-loader.mjs` (como en package.json). Rust:
> `cd src-tauri && cargo test --lib` (11). Backend:
> `CARGO_TARGET_DIR=/var/tmp/pos-offline-target cargo test -p accountant` etc.
>
> Si encontrás un bug: arreglo mínimo + test que falle antes y pase después +
> commit en inglés + `scripts/release-desktop.sh <version> --allow-dirty` (con las
> credenciales R2 del entorno; la clave de firma está en
> `/var/tmp/mara-updater-signer`, y hay que pasarla a `~/.tauri/mara.key`).
> No pushees a `master` ni abras PR sin que te lo pida. Todo lo escrito se lee en
> español; los artefactos técnicos (código, commits) van en inglés. Deudas
> abiertas: H3 (cifrado en reposo), C7 (estado local de aprobación de supervisor),
> D6/C5 (integración real SurrealDB), D9 (correlativos fiscales), MQTT por entorno.

---

## Estado operativo

| Dónde | Rama | Commits | Verificación |
| --- | --- | --- | --- |
| `~/medizin/ERP_medizin_web` | `feat/pos-offline-desktop` (pusheada) | ~90 | suite offline 540/540 + `tsc` limpio; Rust 11/11; web build y desktop build OK; **Mara POS 1.0.12** publicada en R2 |
| `~/medizin/Backend-administrativo-worktrees/pos-offline` | `feat/pos-offline-backend` | 7 | `orders_actions` 562, `medications_agent` 85, `accountant` lease 6, `agent` 21, `role_guard` 20 |
| Mismo repo, worktree | — | — | `cargo-xwin` disponible en la máquina |

Lo verificado de punta a punta: la lógica de cola, stock, lease, Z, arranque
robusto, permisos y transporte está cubierta por tests unitarios y de repositorio
con SQLite temporal y `Forwarder` falso. Lo **no** verificado: cualquier prueba
contra SurrealDB real o contra el broker MQTT (D6/C5).

## Decisiones tomadas (no se renegocian sin motivo)

- **D1** Empaquetado: Tauri v2 + sidecar Next standalone dentro del ejecutable.
- **D2** Base local: SQLite vía `node:sqlite` (sin dependencias nuevas), WAL,
  `synchronous=FULL`, escrito solo por el sidecar.
- **D3** Venta con stock insuficiente al sincronizar: **se aplica igual**, stock
  negativo auditado (`origen=OfflineSync`) y conteo físico obligatorio del lote
  antes del cierre. Rechazarla rompe caja, libro y arqueo a la vez.
- **D4** Sin máquina fiscal (`SIMPLE`/`POS80`): el backend reserva un bloque de
  correlativos al abrir turno; *no está implementado todavía* (ver D9).
- La plataforma la decide el **build** (`NEXT_PUBLIC_BUILD_TARGET`), nunca el
  WebView; `app/api/proxy/route.ts` es intocable en producción.

## Deudas

Ordenadas por impacto. Cada una dice dónde, qué falta y cómo se cierra.

### D1 — Nadie dispara el ciclo de sincronización — RESUELTA

Orquestador en `modules/offline/server/sync-runner.ts` (`runOfflineSync`,
`ensureSyncLoop`), ruta local `/offline/sync`, token del agente en `meta` y loop
que arranca al abrir turno; T24 lo rearranca al reabrir la app sin internet
(rearme de filas colgadas y drenaje de la cola).

### D2 — Salidas legales de la bandeja — RESUELTA
Las tres salidas son acciones locales del sidecar (`/offline/tray/complete`,
`/offline/tray/substitute`, `/offline/tray/anular-devolucion`), exigen turno
abierto, red y el PIN del agente (S16, S17, S18):
- **Completar** rearma la venta en conflicto y su fila del outbox para que el ciclo
  empuje la misma orden (idempotente por `client_order_id`), sin ruta nueva en el
  backend.
- **Sustituir producto** solo en órdenes sin comprobante fiscal: reemplaza la línea
  (producto + lote) en una transacción, recalcula el total, reescribe el payload y
  rearma la venta. Con comprobante emitido queda deshabilitada y explica por qué.
- **Anular con devolución** solo en órdenes con comprobante fiscal: busca la factura
  en el backend, emite la nota de crédito (`POST /admin/notas-credito`) y encola
  la devolución como solicitud (`transaccion`), sin tocar caja ni stock local.
Sin red las tres responden 503 `NEEDS_INTERNET` y la bandeja muestra el motivo.

### D3 — PIN offline — RESUELTA
Al fijar el PIN, el backend guarda además del argon2id un verificador
PBKDF2-HMAC-SHA256 (`agents.pin_offline_verifier`); el lease lo firma como
`agent_pin_verifier`. El POS lo valida offline con `node:crypto`
(`modules/offline/lib/pin-verifier.ts`), lo guarda en `agent_cache.pin_hash`,
bloquea 3 intentos fallidos por 5 minutos y audita cada intento (`pin_attempt`,
migración v3). El gate único es `requireOfflinePin` (`modules/offline/lib/pin.ts`):
lo exigen las tres salidas de la bandeja, la aprobación de supervisor que levanta
el tope de ventas en negativo y, desde T32, el descuento offline por encima del
límite (`modules/offline/lib/discount-limit.ts`: 10 % del subtotal sin descuento,
`DISCOUNT_LIMIT_EXCEEDED`).
Decisión de producto (H4): el PIN sensible es el **PIN propio del agente** (la
misma contraseña del agente), no una credencial separada de supervisor. El
verificador cacheado en `agent_cache.pin_hash` pertenece al agente y a la
terminal: `clearLease` no lo borra, así que si la sesión o el turno se cierra
por sí solo, el mismo agente sigue pudiendo autorizar estas acciones con su PIN.

### D4 — `serie_fiscal` ausente en el lease
El backend omite `serie_fiscal` porque no existe en `sesion_caja` ni en
`pharmacies`. El POS lo modela como `serieFiscal: null`. Definir dónde vive la
serie fiscal por farmacia/turno y agregarla al lease.

### D5 — Credenciales MQTT — ABIERTA POR DECISIÓN
Decisión del humano: **el POS sigue leyendo `MQTT_URL`, `MQTT_USERNAME` y
`MQTT_PASSWORD` del entorno del sidecar**; no se emiten credenciales por
terminal al POS. El broker (EMQX) tiene API REST de administración, así que la
deuda queda con este criterio de cierre: crear el usuario de solo lectura por
farmacia al abrir turno desde el backend y entregarlo en la apertura, el día que
se deje de usar la credencial compartida por entorno. Hoy la credencial va en el
entorno de la máquina del POS (ver `docs/pos-offline-operacion.md` §5).

### D6 — Integración real contra SurrealDB — ABIERTA
Los tests `#[ignore]` de `orders_actions` / `medications_agent` nunca corrieron.
Falta una corrida con base real para idempotencia por `client_order_id`, stock
negativo y estado de orden (ver también C5, del lado del POS).
Criterio de cierre: correr los `#[ignore]` contra una base SurrealDB real y
dejar la evidencia en el log del feature doc.

### D7 — El `.exe` de Windows — CONSTRUIDO
`tauri build --target x86_64-pc-windows-msvc --bundles nsis` con `cargo-xwin`
produce `mara-pos.exe`, `Mara POS_1.0.0_x64-setup.exe` (15 MB) y su firma de
updater (build en unos 2 minutos con cargo cacheado). El sidecar empaquetado
arranca en runtime en loopback y responde la ruta local reservada (probado en
Linux; el binario no corre acá: no hay wine).
Nota de build: `desktop-config.mjs` corre en `beforeBuildCommand`, DESPUÉS de que
Tauri leyó `tauri.conf.json`, así que la pubkey tiene que estar ya en el archivo
(exportar `TAURI_UPDATER_PUBKEY` y correr el script antes del build, o repetir el
build una vez): con el placeholder en el archivo, el final del build falla con
`failed to decode pubkey` al firmar el artefacto de updater.
Falta del lado humano antes de publicar:
- `TAURI_UPDATER_PUBKEY` real y `DESKTOP_UPDATE_BASE_URL`, `.env` de R2 (rotar el
  token que quedó expuesto) y dominio público para el bucket;
- la clave pública del lease para el build (`MARA_POS_LEASE_PUBKEY`, T31): el
  lanzador la exporta al sidecar y escribe `lease-pubkey.txt` junto a `pos.db`, de
  modo que el ancla de confianza no vive dentro de la base;
- firma Authenticode del instalador (`bundle.windows.sign_command`);
- empaquetar el runtime de Node (hoy el shell busca `MARA_POS_NODE`, un
  `node.exe` junto al sidecar o el `node` del PATH);
- humo en Windows real: abrir la app, abrir caja, vender sin red, reconectar.

### D8 — Identificador de terminal — RESUELTA

Si el POS no manda `terminalId`, `/offline/lease` usa `os.hostname()`.
El identificador local sale de `MARA_POS_TERMINAL_ID` o, si no está, del nombre
del equipo (`modules/offline/lib/repos/terminal.ts`). Desde T30 el lease queda
atado a ese `terminal_id` y a `pharmacy_id`: una base copiada a otra máquina se
rechaza con `LEASE_TERMINAL_MISMATCH` / `LEASE_PHARMACY_MISMATCH`.

### D9 — Reserva de correlativos fiscales (D4 del plan)
El bloque de correlativos para `SIMPLE`/`POS80` no está implementado ni en el
backend ni en el POS (§10.1 del plan).

### D10 — Backup antes de migrar — RESUELTA

`getOfflineDriver` copia la base con `backupBeforeMigrate` antes de migrar (destino `<path>.v<n>.bak`).
Desde T29 el respaldo se **verifica** antes de migrar (`DB_BACKUP_FAILED` si no
verifica) y una migración fallida restaura el respaldo (`DB_MIGRATION_FAILED`).

### D11 — Sonda de estado — RESUELTA

T24 cablea la sonda con histéresis (N fallos → offline, M éxitos → online) y
respeta `?probe=1`; el estado del indicador dejó de depender solo de los eventos
del bus.

### D12 — Revisión y entrega — ABIERTA

Rama `feat/pos-offline-desktop`: 53 commits sin PR (10 nuevos de la ronda
T24-T33: `0cd1729` T24, `b335a2f` T25, `90b008b` T26, `52d36c4` T27, `d7be27b`
T28, `d81f658` T29, `5c3cf28` T30, `6e35a08` T31, `c97beb1` T32, `affc86d` T33).
Backend: 7 commits en `feat/pos-offline-backend` (el último `08c089df`: rechaza
la segunda terminal sobre un turno abierto con 409 y expone `vencimiento` en el
listado del cursor).
La review nativa de `cfb04ad` (lineage `review-6005ce6b75996012`) encontró 6
hallazgos severos, corregidos en `dfb330f`; la corrección excedió el presupuesto
de 200 líneas de diff del lineage, que quedó en `correction_required` y solo se
libera con autorización del humano. El corte en 10 PRs encadenados está en la
sección **Entrega** de `odd/tasks/pos-offline-desktop.md`; los commits de esta
ronda se suman a los slices que les tocan (T24-T31 al 7, T32 al 6 y 7, T33 al 2).
Criterio de cierre: liberar el lineage pendiente y publicar los PRs encadenados.

### Deudas abiertas de la ronda T24-T33 (specs S21-S28)

Cada T24-T33 cierra su spec, salvo E6 en su parte de UI. Lo que queda abierto:

#### H3 — Cifrado en reposo
`node:sqlite` no ofrece cifrado de base. Los datos de clientes y el turno viven
en `pos.db` en claro en el disco del POS.
Criterio de cierre: elegir entre SQLCipher (driver/compilación propia) o cifrado
por campo en las tablas sensibles, más la gestión de la clave en el almacén del
sistema (DPAPI en Windows / keystore), y una prueba de que la base copiada a otra
máquina no se puede leer sin la clave.

#### E6 — Superficie de UI del aviso sanitario — RESUELTA
Cerrada en `2fb2182`: el parser del POS expone `sanitaryIncident`/`warnings`,
el store muestra el aviso al cajero con producto y lote, la bandeja cuenta
`sanitaryIncidents` y el payload encolado lleva la tasa congelada del turno.

#### C5 — Sin test de integración del POS contra SurrealDB real (POS)
La ruta de base del POS está tipada y probada solo por unitarios/repositorio con
SQLite temporal: el contrato con SurrealDB real no se ejerció. Es el lado POS de
D6.
Criterio de cierre: una corrida de integración del POS contra el backend con
SurrealDB real (venta offline → sync → orden y stock en el backend).

#### H4 residual — PIN de supervisor para otro cajero — RESUELTA POR DECISIÓN
Decisión del humano: *"El PIN del supervisor es la misma contraseña de ese mismo
agente; si se cerró solo (la sesión terminó), el mismo agente puede hacer esos
casos con su PIN."*
No hay una credencial separada de supervisor: la acción sensible la autoriza el
**PIN propio del agente** que opera la terminal. El verificador PBKDF2 se guarda
en `agent_cache.pin_hash` al emitir el lease y `clearLease` no lo borra
(pertenece al agente y a la terminal, no a la vida del lease). El bloqueo de 3
intentos/5 minutos y la auditoría en `pin_attempt` no cambian. La autorización
por un supervisor distinto presente en la terminal queda como extensión futura,
no como deuda abierta.

#### F2 — Reanudación de la descarga del update — RESUELTA

`update_install` escribe `update-pending.txt` en `app_data_dir` ANTES de
`download_and_install`. Si la app muere a mitad de la descarga (corte de luz,
kill), `retomar_descarga_pendiente` (hilo de fondo al arrancar) ve la marca y
reintenta en bucle: espera a que el portero permita instalar (sin turno abierto
ni pendientes), vuelve a chequear y descarga, y reinicia. Cuando la versión
instalada ya alcanza la marcada, limpia la marca. El turno local no se toca
(SQLite WAL). `cargo test --lib` cubre la comparación de versiones y la marca.

#### C7 — Estado local de aprobación de supervisor pendiente
La aprobación de cierre por supervisor exige internet; sin red el estado queda
pendiente pero no tiene una bandeja/estado local propio que el cajero pueda ver
y retomar al reconectar.
Criterio de cierre: modelar la aprobación pendiente en la base local, mostrarla
en la UI y sincronizarla al volver la red.

#### Señal de auditoría de negativo ausente en el estado de orden del backend
El backend no expone en el estado de la orden una señal de auditoría de stock
negativo: el POS deriva el incidente de su propia bandera local (`negative`).
Criterio de cierre: publicar la señal de auditoría en el estado de la orden y
usarla en el POS en lugar de la bandeja local.

### Notas de entorno
- `/tmp` de esta máquina se llena (tmpfs 16G): correr tests con
  `TMPDIR=/var/tmp`.
- El caché de cargo del backend está en `CARGO_TARGET_DIR=/var/tmp/pos-offline-target`.
- Rutas de tests: ver `package.json` (`test:offline*`).

## Comandos útiles

```bash
# ERP — toda la suite offline
cd ~/medizin/ERP_medizin_web
TMPDIR=/var/tmp node --experimental-sqlite --experimental-strip-types --test \
  modules/offline/lib/*.test.mjs modules/offline/lib/db/*.test.mjs \
  modules/offline/lib/repos/*.test.mjs modules/offline/lib/outbox/*.test.mjs \
  modules/offline/lib/sync/*.test.mjs modules/offline/server/*.test.mjs

# Build desktop
NEXT_PUBLIC_BUILD_TARGET=desktop pnpm run build
npx tauri build --no-bundle

# Backend
cd ~/medizin/Backend-administrativo-worktrees/pos-offline
CARGO_TARGET_DIR=/var/tmp/pos-offline-target cargo test -p orders_actions
```

## Circuito de versión e instalador (v1.0.0 PUBLICADA)

Publicada `1.0.0` en el bucket `maraerp`, prefijo `desktop/`:
- instalador: https://pub-0d2423cd33b6485cb75fd3458b81cf70.r2.dev/desktop/mara-pos-setup.exe
- manifiesto web: `desktop/latest.json` · updater: `desktop/updater.json`
- clave de firma usada: `/var/tmp/mara-updater-signer` (mover a `~/.tauri/mara.key`);
  su pubkey quedó en `src-tauri/tauri.conf.json`.
- URL pública del bucket: dominio administrado de r2.dev habilitado; un dominio
  propio queda como mejora.

Para que la tarjeta del login muestre la descarga hay que setear
`NEXT_PUBLIC_DESKTOP_WINDOWS_URL` en el servicio ERP_medizin_web de Railway
(apuntando al instalador de arriba) y desplegar el código (todavía sin pushear).

## Detalle del circuito (rondas A-C)

Lo que existe: `scripts/release-desktop.sh <version>` (bump en `tauri.conf.json` +
`Cargo.toml`, build NSIS con cargo-xwin, firma minisign obligatoria, subida a R2
de exe+sig versionado, `mara-pos-setup.exe`, `latest.json`, `updater.json` y
`channels/<canal>/updater.json`, `--dry-run`, `--channel`, `--rollback`) y la
tarjeta de descarga web (`InstallersCard`, solo web, URLs por
`NEXT_PUBLIC_DESKTOP_WINDOWS_URL|LINUX_URL|DEB_URL`). El instalador local de
esta ronda es `Mara POS_1.0.0_x64-setup.exe` (15,5 MB) con su `.sig`, firmado con
una clave de humo.

Lo que falta para publicar y que el usuario descargue e instale:
- credenciales de R2 **del bucket del instalador** en el archivo de entorno de la
  raíz (`R2_ACCOUNT_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
  `R2_BUCKET`) — el `--dry-run` las lista como faltantes. OJO: las variables
  `APP__R2_OBJECT_STORAGE__*` del servicio Backend_administrativo en Railway son
  de otro bucket (PDFs y otros archivos), NO sirven para el instalador; el release
  necesita su propio bucket y sus propias credenciales.
- clave real de firma (`~/.tauri/mara.key`, hoy no existe) y `TAURI_UPDATER_PUBKEY`;
- dominio público del bucket y `DESKTOP_UPDATE_BASE_URL` (hoy el endpoint es el
  placeholder `updates.marapos.invalid`);
- `NEXT_PUBLIC_DESKTOP_*` apuntando a las rutas de descarga (o las rutas backend
  `/api/desktop/download/*` y `/api/desktop/updater`, que no existen todavía);
- firma Authenticode del instalador (`bundle.windows.sign_command`);
- empaquetar Node en el instalador (hoy el shell busca `MARA_POS_NODE` o el node
  del PATH) y humo en Windows real.

---

## Estado de deudas al cierre 1.0.19

- **Apertura offline (lease)**: el lease firmado incluye `monto_apertura_ves/usd`;
  el POS los persiste (migración v11 `saldo_teorico_apertura_usd`) y la sesión
  local devuelve el fondo real; el saldo teórico cae al respaldo también sin
  transacciones.
- **C7 aprobación de cierre**: el cierre 2xx del backend queda en
  `meta.cierre_aprobacion`; `OfflineCloseGate` lo muestra y el loop de sync
  consulta `GET /admin/sesiones/{id}` al volver la red y lo limpia cuando el
  supervisor resuelve.
- **Señal de negativo auditado**: el pipeline persiste
  `orders.stock_negativo_auditado`; `GET /admin/Orders/por-cliente/{id}` expone
  `negativeStock` y el POS lo consume (con la bandera local como respaldo).
- **D4/D9 fiscal**: el lease expone `serie_fiscal` (POS80/SIMPLE) y un bloque
  POS80 firmado de 500 correlativos reservado por turno; el POS consume el bloque
  en orden mediante `/offline/fiscal-reserva` y lo guarda en `meta.fiscal_reserva`;
  SIMPLE sigue numerando secuencialmente en el backend al sincronizar.
- **H3 cifrado en reposo**: cifrado por campo AES-256-GCM para
  `order_local.payload_json`, `outbox.payload_json`, `meta`, `agent_cache` y
  `session_lease.signature`; la clave vive en `app_data_dir/db-key.txt` (Tauri la
  pasa por `MARA_POS_DB_KEY`) fuera de `pos.db`; los datos legados se cifran al
  abrir la base. Tests de crypto prueban que una copia de la base sin clave no se
  puede leer.
- **D6/C5 integración real**: corrida contra SurrealDB 3.2.4 aislado en memoria:
  `orders_actions -- --ignored` 60 passed / 33 failed (los fallos son por faltar
  `google_key` en la configuración de infra y el esquema completo de la base);
  pasaron los flujos relevantes: `insert_order_decreases_pharmacy_inventory_stock`,
  `sale_crossing_lots_persists_sealed_sublines_and_lot_trace`,
  `la_secuencia_simple_vive_por_farmacia_en_la_base`,
  `el_modo_se_deriva_de_la_fila_de_la_farmacia` y los `client_order_*`.
  `medications_agent -- --ignored`: 16 passed / 28 failed por la base vacía sin
  esquema. Queda pendiente para CI/real: correrlos contra una base con el esquema
  completo y la configuración de infra.
- **D5 MQTT** sigue por decisión humana usando variables de entorno;
  **D7** (Authenticode, Node empaquetado, humo Windows), **D12** (PRs) y la
  rotación de tokens R2 quedan como acciones humanas.

