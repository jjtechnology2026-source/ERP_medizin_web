# Traspaso: POS offline de Mara (web + desktop, mismo código)

Documento para retomar el trabajo en una sesión nueva, con el prompt listo para
pegar y el inventario de deudas con archivo, causa y criterio de cierre.

---

## PROMPT PARA LA SESIÓN NUEVA (copiar y pegar)

> Estoy retomando el POS offline de Mara. Leé primero
> `odd/tasks/pos-offline-desktop.md` (specs S1-S15, tareas T1-T19, matriz de 60
> casos borde, sección **Entrega** con el corte en 10 PRs) y
> `docs/pos-offline-operacion.md` (runbook). El diseño está en
> `docs/planificacion-modo-offline-desktop.md`.
>
> Estado: la rama `feat/pos-offline-desktop` (ERP, 36 commits, ~250 tests
> offline) y la rama `feat/pos-offline-backend` en el worktree
> `/home/enzo/medizin/Backend-administrativo-worktrees/pos-offline` (6 commits)
> están **sin pushear y sin PR**. Todo lo funcional está implementado; lo que
> queda es la lista de deudas de `docs/handoff-pos-offline.md` (§ Deudas).
>
> D1 (sync runner), D8 (terminal) y D10 (backup) ya están resueltas. Seguí por D2
> (salidas legales de la bandeja), D3 (PIN offline), D5 (credenciales MQTT por
> terminal) y D7 (build Windows). Corré los tests
> con `TMPDIR=/var/tmp` (el `/tmp` de la máquina se llena). No pushees ni abras
> PR sin que te lo pida. Todo lo escrito se lee en español; los artefactos
> técnicos (código, commits) van en inglés.

---

## Estado operativo

| Dónde | Rama | Commits | Verificación |
| --- | --- | --- | --- |
| `~/medizin/ERP_medizin_web` | `feat/pos-offline-desktop` | ~36 | 238 tests offline + 8 config desktop; `tsc` limpio; `next build` desktop OK |
| `~/medizin/Backend-administrativo-worktrees/pos-offline` | `feat/pos-offline-backend` | 6 | `orders_actions` 562, `medications_agent` 85, `accountant` lease 6, `agent` 21, `role_guard` 20 |
| Mismo repo, worktree | — | — | `cargo-xwin` disponible en la máquina |

Lo verificado de punta a punta: la lógica de cola, stock, lease, Z y transporte
está cubierta por tests unitarios y de repositorio con SQLite temporal y
`Forwarder` falso. Lo **no** verificado: compilación completa del `.exe` y
cualquier prueba contra SurrealDB real o contra el broker MQTT.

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
`ensureSyncLoop`), ruta local `/offline/sync`, token del agente guardado en
`meta` por la ruta `/api/offline`, y loop que arranca al abrir turno.
`runSyncCycle` (`modules/offline/lib/sync/engine.ts`), `createHttpTransport`
(`modules/offline/server/transport.ts`) y `wrapTransportWithEffects`
(`modules/offline/lib/sync/apply.ts`) existen y están testeados, pero **ningún
código de producción los llama**: las ventas quedan en `outbox` para siempre.
Falta:
- un orquestador en el sidecar (`modules/offline/server/sync-runner.ts`) que
  corra el ciclo con temporizador + al volver la red + tras encolar;
- exponerlo por la ruta local (p. ej. `/offline/sync`) o desde un evento del
  sidecar, y dispararlo también desde el indicador de la UI;
- encadenar `applyConfirmOutcome` (ya envuelto por el wrapper) al resultado;
- test: venta encolada → ciclo → orden `synced` y movimiento `synced_at`.

### D2 — Salidas legales de la bandeja — RESUELTA
Las tres salidas son acciones locales del sidecar (`/offline/tray/complete`,
`/offline/tray/substitute`, `/offline/tray/anular-devolucion`), exigen turno
abierto, red y PIN de supervisor (S16, S17, S18):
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
lo exigen las tres salidas de la bandeja y la aprobación de supervisor que levanta
el tope de ventas en negativo.
Pendiente de producto: el límite de descuento offline (caso D3 de la matriz) no
existe todavía en el sistema; cuando exista, su gate es el mismo helper.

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

### D6 — Integración real contra SurrealDB
Los tests `#[ignore]` de `orders_actions` / `medications_agent` nunca corrieron.
Falta una corrida con base real para idempotencia por `client_order_id`, stock
negativo y estado de orden.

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
- firma Authenticode del instalador (`bundle.windows.sign_command`);
- empaquetar el runtime de Node (hoy el shell busca `MARA_POS_NODE`, un
  `node.exe` junto al sidecar o el `node` del PATH);
- humo en Windows real: abrir la app, abrir caja, vender sin red, reconectar.

### D8 — Identificador de terminal — RESUELTA

Si el POS no manda `terminalId`, `/offline/lease` usa `os.hostname()`.
El POS manda `terminalId: undefined` en `/offline/lease`; el lease queda con
`terminal_id` nulo. Definir de dónde sale (config del equipo / nombre de PC).

### D9 — Reserva de correlativos fiscales (D4 del plan)
El bloque de correlativos para `SIMPLE`/`POS80` no está implementado ni en el
backend ni en el POS (§10.1 del plan).

### D10 — Backup antes de migrar — RESUELTA

`getOfflineDriver` copia la base con `backupBeforeMigrate` antes de migrar (destino `<path>.v<n>.bak`).
`backupBeforeMigrate` existe en `modules/offline/lib/db/integrity.ts` pero el
arranque no lo invoca. Llamarlo en `getOfflineDriver` antes de `migrate` y
verificar la copia.

### D11 — `?probe=1` no lo manda nadie
El gate asume online salvo `?probe=1`; el cliente nunca lo manda. El estado
offline del indicador se apoya en los eventos del bus, no en una sonda activa.
Definir una sonda periódica real (§3 del plan: histéresis con N fallos / M éxitos).

### D12 — Revisión y entrega

Rama `feat/pos-offline-desktop` (commits nuevos): `cfb04ad` T20 salidas de la
bandeja, `6ea6813` T21 PIN offline, `68dc12b` docs, `7532709` aprobación de
supervisor verificada, `dfb330f` corrección de los hallazgos de la review. La
review nativa de `cfb04ad` (lineage `review-6005ce6b75996012`) encontró 6
hallazgos severos, todos corregidos en `dfb330f`; la corrección excede el
presupuesto de 200 líneas de diff del lineage, que quedó en
`correction_required` y sólo se libera con autorización del humano. Para
revisar hay que partir en candidatos más chicos.
35+ commits sin PR. El corte en 10 PRs encadenados está en la sección **Entrega**
de `odd/tasks/pos-offline-desktop.md`. El switch de review está en on: corresponde
`assess` + `inspect` cuando se publique.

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
