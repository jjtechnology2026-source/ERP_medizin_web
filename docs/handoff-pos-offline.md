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

### D2 — Salidas legales de la bandeja deshabilitadas
`modules/offline/components/OfflinePendingPanel.tsx`: los botones completar /
sustituir / anular con devolución están apagados a propósito (T10). Falta el
flujo real (backend + UI) para cada uno; anular con devolución requiere nota de
crédito online.

### D3 — PIN offline sin cablear
El lease trae `agent_pin_hash` (backend) y la tabla `agent_cache` tiene
`pin_hash`, pero nada lo guarda ni lo compara. Falta: guardar el hash al emitir
el lease y validar PIN en las acciones sensibles (`sellGate`/`OfflineNeedsInternetDialog`).

### D4 — `serie_fiscal` ausente en el lease
El backend omite `serie_fiscal` porque no existe en `sesion_caja` ni en
`pharmacies`. El POS lo modela como `serieFiscal: null`. Definir dónde vive la
serie fiscal por farmacia/turno y agregarla al lease.

### D5 — Credenciales MQTT por terminal
El suscriptor (`modules/offline/server/delta-subscriber.ts`) usa `MQTT_URL`,
`MQTT_USERNAME`, `MQTT_PASSWORD` de entorno. El broker exige autenticación y no
hay emisión de credenciales por terminal con ACL de solo lectura por farmacia.

### D6 — Integración real contra SurrealDB
Los tests `#[ignore]` de `orders_actions` / `medications_agent` nunca corrieron.
Falta una corrida con base real para idempotencia por `client_order_id`, stock
negativo y estado de orden.

### D7 — El `.exe` de Windows no se construyó
Avance: `cargo check` del shell pasa; `next build` con
`NEXT_PUBLIC_BUILD_TARGET=desktop` pasa; `tauri build --no-bundle` en Linux está
en curso (último fallo, ya corregido: symlinks rotos de pnpm en `sidecar/`).
Falta:
- `tauri build --target x86_64-pc-windows-msvc --bundles nsis` con `cargo-xwin`;
- provisión de `TAURI_UPDATER_PUBKEY`, `DESKTOP_UPDATE_BASE_URL`, `.env` de R2
  (rotar el token que quedó expuesto) y dominio público para el bucket;
- firma Authenticode del instalador;
- prueba de humo real: abrir la app, abrir caja, vender sin red, reconectar.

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
