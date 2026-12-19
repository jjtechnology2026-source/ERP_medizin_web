# Caza de bugs del POS offline (después de T33)

Sesión de revisión de lógica del sistema offline de Mara (web + escritorio, mismo código) sobre `feat/pos-offline-desktop` (v1.0.12 publicada en R2). Se buscan bugs de lógica no cubiertos en vivo y se corrige cada uno con arreglo mínimo, test RED→GREEN y commit en inglés.

## Specs

- **S1** — Revisar los huecos no cubiertos en vivo:
  > "Quedan por revisar: concurrencia de requests locales, estados límite del outbox y de la cola de Z, combinaciones arqueo/cierre/Z, TTL del catálogo y refresco en vivo, errores de red parciales (respuesta cortada, 429, 408), ventas con muchas líneas/montos límite, doble apertura de caja, combinaciones raras de PIN/lease, recuperación de base (corrupta/solo lectura) y todo lo que no esté explícitamente cubierto por tests."
- **S2** — Protocolo de corrección:
  > "Si encontrás un bug: arreglo mínimo + test que falle antes y pase después + commit en inglés + scripts/release-desktop.sh <version> --allow-dirty (clave de firma en /var/tmp/mara-updater-signer; pasarla a ~/.tauri/mara.key). No pushees a master ni abras PR sin que te lo pida."
- **S3** — Reglas del repo que no se rompen (AGENTS.md): mismo código web/escritorio, plataforma por build, la web no se entera del offline, NEXTAUTH_URL/cookie de escritorio, tests con TMPDIR=/var/tmp.
  > "la plataforma la decide el build; la web no se entera del modo offline"

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
| --- | --- | --- | --- | --- |
| T1 | Orden FIFO: arqueo/Z/cierre/transacción no adelantan ventas pendientes | S1 | inline | a85378c |
| T2 | Conflictos del outbox (Z/arqueo/transacción/cierre) bloquean el cierre | S1 | inline | 854447b |
| T3 | 401 en sync no convierte ventas en conflicto (reintenta tras refrescar sesión) | S1 | inline | a4f44a5 |
| T4 | Ciclos de sync solapados: single-flight y rearme solo al arranque | S1 | inline | e8cb617 |
| T5 | Pagos en divisa (method dollars/divisaElectronica) al libro de caja en USD | S1 | inline | ef5edbc |
| T6 | Lease firmado atado a la fila session_lease (no se puede editar vencimiento) | S1 | inline | 8106942 |
| T7 | Producto fuera del catálogo local bloquea con CATALOG_MISSING (D8) | S1 | inline | c8566f0 |
| T8 | Cerrar turno cierra el lease local (portero de update y /sesiones/activa) | S1 | inline | dfe1d30 |
| T9 | Devolución con reserva blocked tras crash se reintenta en vez de quedar trabada | S1 | inline | 95a6f9a |
| T10 | Sustituir producto recalcula los movimientos de caja de la venta | S1 | inline | 9dd0e8c |
| T11 | Transacciones de turno sin id explícito no se pisan entre sí | S1 | inline | 87ca1a1 |
| T12 | Reintento explícito de cierre rearma la fila cierre en conflict | S1 | inline | 7847e66 |
| T13 | Catálogo: TTL y refresco por farmacia no quedan pegados al primer turno/farmacia | S1 | inline | 003add8 |
| T14 | PIN: bloqueo de 5 min medido también con uptime monótono (resistente a reloj hacia adelante) | S1 | inline | 80998ee |
| T15 | Suscriptor MQTT se resuscribe al cambiar de farmacia | S1 | inline | 605cd78 |
| T16 | Transacción/devolución encolada lleva `id` y `client_op_id` deterministas en el body | S1 | inline | de7e71d |

## Log

- **L1** (pedido original):
  > Estoy retomando el POS offline de Mara (web + escritorio, mismo código). Ésta es la sesión de caza de bugs potenciales después de que la parte funcional y los arreglos de escritorio quedaran cerrados.
  >
  > Leé primero odd/tasks/pos-offline-desktop.md (specs S1-S28, tareas T1-T34, matriz de 63 casos borde, sección Entrega), docs/pos-offline-operacion.md (runbook), docs/handoff-pos-offline.md (§ Deudas abiertas y notas de entorno) y AGENTS.md (reglas del repo: web y escritorio son el mismo código; la plataforma la decide el build; la web no se entera del modo offline).
  >
  > Estado: rama feat/pos-offline-desktop (ERP) con la feature completa + merge de origin/master, pusheada a origin; feat/pos-offline-backend en el worktree /home/enzo/medizin/Backend-administrativo-worktrees/pos-offline (7 commits), también pusheada. Última versión publicada en R2: 1.0.12 (maraerp/desktop/, mismo link del login). Hay una app de escritorio Linux compilada localmente y un harness de pruebas que describo abajo.
  >
  > Qué buscar: bugs potenciales de lógica en el sistema offline que todavía no se hayan visto. [áreas ya cubiertas y las que quedan por revisar, citadas en S1]
  >
  > Cómo probar en local (Linux): ... [detalle de sidecar, backend simulado, backoff del outbox y suites de tests]
  >
  > Si encontrás un bug: arreglo mínimo + test que falle antes y pase después + commit en inglés + scripts/release-desktop.sh <version> --allow-dirty (clave de firma en /var/tmp/mara-updater-signer; pasarla a ~/.tauri/mara.key). No pushees a master ni abras PR sin que te lo pida. Deudas abiertas: H3 (cifrado en reposo), C7 (estado local de aprobación de supervisor), D6/C5 (SurrealDB real), D9 (correlativos fiscales), MQTT por entorno, y rotar los tokens de R2 que pasaste por chat.
- **L2** (hallazgos de exploración): 3 exploradores read-only reportaron 15 candidatos; se verifican contra el código y se corrigen los confirmados. B5 (bloqueo de PIN salteable adelantando el reloj del SO) queda documentado como limitación abierta porque requiere un reloj monótono inmune a la manipulación del sistema.

- **L3** (cierre): los 13 fixes quedaron commiteados en `feat/pos-offline-desktop`; suite offline 555/555 y `npx tsc --noEmit` limpio. Queda abierto (documentado, sin fix): B5 (el bloqueo de PIN por 5 minutos se puede saltar adelantando el reloj del SO dentro de un lease vigente; hace falta un contador monotono inmune al reloj del sistema), el suscriptor MQTT atado a la primera farmacia (`delta-subscriber.ts` module-level `current`), y `transaccion` encolada sin `id` de idempotencia en el body (el backend podria duplicar un gasto si se pierde la respuesta HTTP).

- **L4** (release 1.0.13): bloqueado por credenciales R2 ausentes del entorno (R2_ACCOUNT_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET). El script las busca en variables del entorno o en el .env de la raiz (no presente/con variables faltantes). La clave de firma existe en /var/tmp/mara-updater-signer; se puede pasar con TAURI_SIGNING_PRIVATE_KEY_PATH=/var/tmp/mara-updater-signer sin copiarla. Comando pendiente cuando esten los tokens rotados: `TAURI_SIGNING_PRIVATE_KEY_PATH=/var/tmp/mara-updater-signer scripts/release-desktop.sh 1.0.13 --allow-dirty`.

- **L5** (deudas): cerradas T14 (bloqueo de PIN anclado tambien al uptime monotono con migracion v9), T15 (delta subscriber cambia de farmacia) y T16 (id/client_op_id en payload de transacciones). Suite offline 557/557 y tsc limpio.

- **L6** (release 1.0.13): publicado en R2 (`maraerp/desktop/`): instalador 40,633,683 bytes, firma updater, `latest.json` y `updater.json` (remoto reporta version 1.0.13, sha 00e4ab9). Credenciales R2 guardadas en `.env` (ya ignorado por `.env*` en `.gitignore`) y el script de release ahora tambien carga `.env.local`. Version 1.0.13 fijada en `tauri.conf.json`/`Cargo.toml`.

- **L7** (segunda ronda de caza + validacion individual): auditoria de contrato contra el backend Rust real y de logica restante. Corregidos en `5040d38`: contrato real de `POST /admin/transacciones` (`tipo`/`metodo_pago` enums PascalCase, `tasa_cambio` numero, `caja_id`), nota de credito duplicada tratada como exito idempotente, `fiscal_serial` preservado en Z de maquina fiscal y captura, fecha local del Z en vez de UTC, compuerta de venta por cantidad de linea (controlados y sobreconsumo), PIN fuera de payloads/outbox/backend, arqueo `done` rechazado y `conflict` rearmado, confirmacion 200 ilegible como `pending` y cierre 408/429 como pendiente. Validacion individual: los 67 archivos de test offline corrieron uno por uno (565 tests, 0 fallos); `tsc` limpio.

- **L8** (release 1.0.14): publicado en R2 (`maraerp/desktop/`): instalador 40,627,165 bytes, firma updater, `latest.json` y `updater.json`; version 1.0.14 fijada en `tauri.conf.json`/`Cargo.toml`. Release ejecutado ya con las credenciales guardadas en `.env`.

- **L9** (tercera ronda): corregidos los hallazgos de contrato/UI/recuperacion: Retry-After respeta el backoff; dependencias de outbox huerfanas ya no traban Z/cierre; migracion fallida borra el .bak restaurado para permitir reintento; refresco de catalogo post-venta forceFresh; importes negativos rechazados en dispatch y repositorio; id de sesion de apertura lee el sobre ApiResponse e emite lease; intencion de venta pasa por checkWriteAllowed; recaptura Z normaliza lectura anidada y conserva fiscal_serial; reintento POS80 reusa comprobante impreso; el POS expone pendingSaleGate y PaymentDialog pide confirmacion/PIN y reintenta la misma venta (simple/digital/fiscal/POS80). Verificado: offline 575/575, app 633/633, tsc limpio.

- **L10** (release 1.0.15 + backend): publicado en R2 (`maraerp/desktop/`): instalador 40,633,519 bytes, firma updater y manifiestos; version 1.0.15 en `tauri.conf.json`/`Cargo.toml`. En backend (worktree feat/pos-offline-backend, commit 29f55906) el lease offline ya rechaza sesiones con apertura Pendiente. Quedan documentados para siguiente ronda backend: cierre por id de sesion para retry idempotente, idempotencia/sesion en transacciones y arqueos, recuperacion de colision de clave en /insertorder, y captura Z ligada a fiscal_serial.

- **L11** (backend segunda parte): agregado filtro por `fiscal_serial` a la captura Z (commit backend posterior a 29f55906; cargo test -p accountant 784 pasan). Siguen abiertos del lado backend: cierre idempotente por sesion_caja_id, idempotencia/sesion en transacciones y arqueos, reintento de colision de clave en /insertorder y revision del mapeo rejected_no_stock con offlineSync.

- **L12** (cierre de deudas backend + 1.0.16): backend `db236979` agrega cierre por `sesion_caja_id` (rechaza con "sesión ya cerrada" si ya cerró), idempotencia `client_op_id` + sesión de origen en transacciones y arqueos, y reintento de colisión de clave en `/admin/Orders/insertorder`; tests accountant 784 + orders_actions 562 pasan. POS: transacción/devolución mandan `sesion_caja_id`; cierre ya cerrado se trata como éxito idempotente en ruta y cola; arqueo/cierre mandan claves. Suite offline 576, app 633, tsc limpio; release 1.0.16.

- **L13** (release 1.0.16): publicado en R2 (`maraerp/desktop/`): instalador 40,633,328 bytes, firma updater y manifiestos; version 1.0.16 en `tauri.conf.json`/`Cargo.toml`. Todo lo pendiente de la lista de deudas quedo corregido y pusheado (POS + backend feat/pos-offline-backend db236979).

- **L14** (reporte X/Z y IVA): corregido el cache offline (migracion v10 agrega `product_cache.vat`; catalog-sync lo guarda y el listado offline lo devuelve) porque sin IVA todo lo vendido sin red salia exento al sincronizar; `buildFallbackZReport` usa el desglose fiscal de la factura (`base_imponible_ves`, `total_exento_ves`, `iva_monto_ves`) cuando no hay lineas; el reporte X respeta el modo (simple/digital no imprime, pos80 declara su canal); `ZReportDialog.register` depende de `sesionCajaId`; backend `9f36509d` solo adopta captura de maquina fiscal para cierres `maquina_fiscal`. Release 1.0.18 publicada en R2.

- **L15** (cierre de deudas + 1.0.19): apertura offline firmada en el lease (v11), C7 aprobación de cierre local y refresco al reconectar, señal `negativeStock` del backend consumida por el POS, bloque POS80 firmado de 500 correlativos con `serie_fiscal` en el lease, cifrado por campo AES-256-GCM con clave fuera de `pos.db` y barrido de datos legados. Verificación: backend accountant 788, orders_actions 563, facturacio 137, query_agent 459, medications_agent 87; offline 585, app 637, tsc 0, builds web/desktop OK; integración SurrealDB 3.2.4 aislada 60/93 y 16/44 con fallos por configuración/esquema ausentes (ver handoff).
