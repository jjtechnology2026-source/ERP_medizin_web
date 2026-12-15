# POS offline para desktop, mismo código que web

Feature de modo offline para el POS de farmacia: venta, inventario y turno de caja siguen operando sin internet y sincronizan al volver. Una sola base de código para web y desktop; las capacidades se activan por plataforma.
Plan de diseño: `docs/planificacion-modo-offline-desktop.md`.

## Specs

- **S1** — Mismo código para web y desktop; lo que cambia son las capacidades activadas.
  > "el web y el de estos van a funcionar los mismos que cuando yo desplega una web fino se va a desplegar en web y bueno se yo después genera otra de estos pues lo subo alrededor me entiendes pero lo que quiero es que este que convivan pues me entiendes con el mismo código lo único que la con una se va a activar una cosa y con otros no"

- **S2** — La venta sin internet se guarda local y se avisa al cajero; sincroniza al volver la conexión.
  > "si se fue el internet y se trató de lanzar una orden esa orden se guarde local abrazo un modal arriba pequeño y digas mira la orden se guardó local cuando hay internet se sincroniza"

- **S3** — La aplicación se abre con internet: se cargan productos y agente.
  > "se tiene que abrir con internet para que se cargan los productos se cargue el agente"

- **S4** — El cierre de caja exige internet.
  > "desde ese punto de abre hasta el traspaso para el proyecto de traspaso se tiene que hacer con internet o por menos el cierre de caja"

- **S5** — El inventario se mantiene local por un período corto y se sincroniza con el backend y con los demás inventarios.
  > "se quieren hacer que se guarde por un breve periodo de tiempo el inventario en manera local para que lo tengas cargado"

  > "después se sincronice con los demás inventarios a través de mqtt"

- **S6** — Todo el turno queda almacenado en local para poder hacer el arqueo de caja.
  > "el agente tiene que tiene un cierre de cada marqueo y ese arqueo tú lo tienes que tener en local me tienes si no internet mira tengo todo desde comencé porque a lo mejor tuviste un rato internet y después se hubo pero esa primera venta lo mismo no almacenate por lo cual tienes que almacenar todo en ese turno esa persona hasta que cierre la caja"

- **S7** — Si se cierra la aplicación sin internet, al reabrirla los datos siguen ahí y el turno continúa.
  > "si cierro y abro la aplicación por ejemplo si me cerró la aplicación la necesito la puedo la necesito volver a abrir y no hay internet pero van a estar almacenando"

- **S8** — Corte de luz, cierre inesperado o caída de la aplicación no pierden ni corrompen el turno.
  > "se fue la luz salió la me salió el aplicativo necesito entrar los mil casos que pueden pasar los tomates en cuenta si los tomate en cuenta"

- **S9** — En web no se muestran modales ni funcionalidad de escritorio.
  > "si estoy en la web no me va a mostrar modales que a lo mejor si se abren en en en el en el formato desktop me entiende"

- **S10** — Cobertura explícita de casos borde del rol del vendedor y del turno.
  > "quiero saber si toma en cuenta todo caso que a lo mejor no abordé que me hagan falta tomando el rol de la de la gente del vendedor toda la información que necesito con cierre de caja si no internet si hubo internet todo ese tipo de cosas"

- **S11** — Decisión aprobada (D3): una venta cobrada sin stock disponible se aplica igual, con stock negativo auditado y conteo obligatorio del lote antes del cierre.
  > "Aceptar la venta con stock negativo auditado"

- **S12** — El ejecutable y el instalador llevan el logo de Mara, igual que el administrador de farmacia y el aplicativo de restaurante: al instalar se ve el símbolo de Mara.
  > "toma en cuenta que va a ser igualito que en el administrador de farmacia de igualito que en el aplicativo de restaurante utiliza el logo de Mara, busca el logo que por ahí debe estar, lo utilizas para el ejecutable y para que para el instalador, cuando yo instale eso, salga el símbolo de Mara"

- **S13** — En la web, debajo del login, se ofrece la descarga del instalador (igual que en restaurante). Desde el ejecutable no se descarga nada.
  > "en la página web, cuando yo lo puedo descargar, igual que en el restaurante, sabes que tenés el login y abajo tú puedes hacer esa descarga de ese instalador. También lo quiero igualmente así, en el, en el en el, aquí en el RP, pues que salga abajo, que puedes cargarlo cuando sea web. Si es de esto, no, no se puede descargar, pues, nada más desde el web"

- **S14** — Un script de release equivalente al de restaurante, en este repo: crea la versión y la sube a R2 de una sola vez, alimentándose de las credenciales de Cloudflare puestas en el archivo `.env`.
  > "toma en cuenta de ser el tiene el restaurante tiene un tiene un script para correr para crear la nueva versión y subirla de una vez el red haz un script equivalente y colocalo en este repo claro que después yo tenga que inyectarles las credenciales pues en archivo punto emp donde están las credenciales de de clofer y bueno desde ahí él se alimenta y la sube de una sola vez para que subirlo también automático si queremos subir nosotros propiamente"

- **S15** — Un Z capturado sin internet se sincroniza al volver la conexión, con su lectura de máquina, y cubre los tres modos de facturación (máquina fiscal, pos80, libro).
  > "En el caso de que existe offline un reporte Z y no puede llegar al backend después, cuando haya Internet, se va a sincronizar ese reporte Z a la máquina fiscal ejemplo. Y ya abarca otros casos los otros modos de facturación."

- **S16** — `Completar` sobre una venta en conflicto reintenta el envío de la misma orden, sin ruta nueva en el backend (idempotencia por `client_order_id`).
  > "Reintentar el envío de la misma orden"

- **S17** — `Sustituir producto` se habilita solo en órdenes sin comprobante fiscal; con comprobante emitido la única salida legal es anular con devolución (nota de crédito online).
  > "Solo si no hay comprobante fiscal"

- **S18** — El PIN del agente se valida sin internet contra lo emitido en el lease, y una acción sensible (descuento sobre el límite, salidas de la bandeja, aprobación de supervisor) lo exige; el PIN adivinado por fuerza bruta se bloquea y se audita (casos D3 y H5 de la matriz).
  > "El lease trae `agent_pin_hash` (backend) y la tabla `agent_cache` tiene `pin_hash`, pero nada lo guarda ni lo compara. Falta: guardar el hash al emitir el lease y validar PIN en las acciones sensibles (`sellGate`/`OfflineNeedsInternetDialog`)."

- **S19** — Las credenciales MQTT viven en el entorno del sidecar en la máquina del POS (`MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`): no se emiten credenciales por terminal al POS. El broker (EMQX) tiene API REST de administración, así que emitir credenciales de solo lectura por farmacia al abrir turno queda como deuda abierta, con criterio de cierre.
  > "EMQX con API REST de administración"
  > "El suscriptor (`modules/offline/server/delta-subscriber.ts`) usa `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD` de entorno. El broker exige autenticación y no hay emisión de credenciales por terminal con ACL de solo lectura por farmacia."
  > "Quedan en el .env del sidecar, como hoy"

- **S20** — El instalador NSIS de Windows se construye con `cargo-xwin` y el sidecar empaquetado arranca en runtime.
  > "- `tauri build --target x86_64-pc-windows-msvc --bundles nsis` con `cargo-xwin`;"
  > "- prueba de humo real: abrir la app, abrir caja, vender sin red, reconectar."

- **S21** — Reabrir la app sin internet restaura el turno activo y el ciclo de sincronización: la sesión abierta se recupera, las filas colgadas se rearman y la cola se vacía sola.
  > "si cierro y abro la aplicación por ejemplo si me cerró la aplicación la necesito la puedo la necesito volver a abrir y no hay internet pero van a estar almacenando"

- **S22** — El catálogo local se carga al abrir turno y el escaneo/búsqueda offline encuentra los productos; los deltas de inventario por MQTT aplican sobre ese catálogo y el refresco por HTTP sigue si el broker está caído.
  > "se quieren hacer que se guarde por un breve periodo de tiempo el inventario en manera local para que lo tengas cargado"

- **S23** — Las compuertas de venta se aplican de verdad al cobrar sin red: controlado con stock 0 bloqueado, stock efectivo 0 con confirmación, tope de negativos con PIN de supervisor, venta a crédito bloqueada, traspaso de efectivo prohibido y tasa congelada al abrir turno.

- **S24** — Cierre, arqueo y Z: el arqueo se encola y se sube tal cual, el Z capturado sin red entra a la cola, el cierre queda bloqueado de verdad con la lista de pendientes, y una venta anulada con nota de crédito deja de trabar el cierre.

- **S25** — Respuestas y cola: un 502/503 encola la venta igual que offline, la respuesta offline 201 se lee como venta guardada y el conteo de lotes negativos sigue exigiéndose hasta que se cuenta.

- **S26** — Arranque robusto: integridad de la base al arrancar, backup verificado antes de migrar, base sin espacio bloqueada antes de cobrar, y una venta impresa sin persistir detectada al arrancar.

- **S27** — Seguridad de datos: lease atado a terminal y farmacia, contador monótono contra reloj manipulado, permisos de bandeja acotados y PIN de supervisor real.

- **S28** — Actualizaciones: el ejecutable no se actualiza con turno abierto ni con pendientes, el estado "sin conexión" se distingue de "al día" y `min_app_version` corta la terminal vieja.

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
| --- | --- | --- | --- | --- |
| T1 | Documento de feature y matriz de casos borde | S10 | inline | hecho |
| T2 | Capa de plataforma y capacidades (`modules/offline/lib/capabilities.ts`) | S1, S9 | inline | cfb4082 |
| T3 | Núcleo de persistencia: driver `node:sqlite`, esquema, migraciones | S7, S8 | inline | d8b54e9 |
| T4 | Repositorios locales: meta, lease, agente, catálogo, orden, caja, outbox, inbox | S2, S6, S7 | inline | ae6fcf6 |
| T5 | Dominio de stock efectivo, controlados y topes anti abuso | S5, S11 | inline | 79ef287 |
| T6 | Motor de outbox: FIFO, backoff, estados, rearme tras crash | S2, S6, S8 | inline | ae6fcf6 |
| T7 | Motor de sincronización push + confirmación de estado real | S2, S11 | inline | 79ef287 |
| T8 | Portero offline, ruta `/api/offline` y efectos de sync | S1, S2, S9 | inline | 9ba87c4 |
| T9 | Backend: idempotencia, stock negativo para `offline_sync`, orden por cliente | S2, S11 | writer | 6b37880, 9ad00cc (backend) |
| T10 | UI: aviso "guardada local", indicador, bandeja, bloqueo de cierre | S2, S9 | writer | a88b07d |
| T11 | Tauri + sidecar + updater + release | S7 | writer | cc80a31 |
| T12 | MQTT: deltas de inventario | S5 | writer | dbbee88 (emisión) + suscriptor en el sidecar; requiere `MQTT_URL` |
| T13 | Lease offline firmado y PIN del agente | S3, S4, S6 | writer | 98f5d8a + emisión, verificación, exigencia y disparo en la apertura |
| T14 | Runbook de incidentes y documentación de operación | S10 | inline | este commit |
| T15 | Iconos Mara del ejecutable y del instalador | S12 | writer | cc80a31 |
| T16 | Descarga del instalador debajo del login, solo en web | S13 | inline | cfb4082 |
| T17 | Script de release a R2 (`scripts/release-desktop.sh`) | S14 | inline | b917d2e |
| T18 | Transporte real de sincronización y Z offline para los tres modos de facturación | S15, S4 | writer | hecho |
| T19 | Conteo físico del lote negativo antes del cierre (`uncountedNegatives`) | S11, S4 | inline | hecho |
| T20 | Salidas legales de la bandeja: completar, sustituir y anular con devolución | S16, S17 | writer | cfb04ad + dfb330f (corrección de review) |
| T21 | PIN offline: verificador en el lease, gate de acciones sensibles y bloqueo por intentos | S18 | writer | 6ea6813 + 7532709 + 59776fed (backend) |
| T22 | Credenciales MQTT por terminal emitidas por el backend desde la API de EMQX | S19 | writer | descartada (el POS lee las credenciales MQTT del entorno del sidecar) |
| T23 | Build Windows (NSIS) y prueba de humo del sidecar en runtime | S20 | inline | evidencia en L11 |
| T24 | Reabrir sin internet: turno activo, rearme y ciclo de sync al arrancar | S21 | writer | 0cd1729 |
| T25 | Catálogo local cargado al abrir turno, búsqueda offline y deltas MQTT | S22 | writer | b335a2f |
| T26 | Compuertas de venta cableadas, crédito/traspaso bloqueados, tasa congelada | S23 | writer | 90b008b |
| T27 | Cierre, arqueo encolado, Z offline y cierre liberado tras la nota de crédito | S24 | writer | 52d36c4 |
| T28 | 502/503 a la cola, 201 legible y conteo de negativos persistente | S25 | writer | d7be27b |
| T29 | Arranque robusto: integridad, backup verificado, disco lleno, ticket sin persistir | S26 | writer | d81f658 |
| T30 | Seguridad de datos: atado del lease, contador monótono, permisos y PIN supervisor | S27 | writer | 5c3cf28 |
| T31 | Actualizaciones con turno abierto, estado sin conexión y min_app_version | S28 | writer | 6e35a08 |
| T32 | Primer arranque offline bloqueado, `CIERRE_PENDIENTE`, tope de descuento offline, recaptura de Z y auditoría del cambio de catálogo | S21, S22, S23, S24 | writer | c97beb1 |
| T33 | Lotes vencidos marcados al cobrar con la fecha local | S22, S23 | writer | affc86d + 08c089df (backend) |

## Casos borde

Cada caso tiene comportamiento esperado y la tarea que lo cubre. "Bloquear" significa mensaje explícito al cajero, nunca falla silenciosa.

### A. Conectividad y arranque

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| A1 | Primer arranque sin internet, nunca hubo login | Pantalla bloqueante: se necesita internet para iniciar turno | T8, T13 |
| A2 | Se cae la red durante el login | Error explícito, sin sesión a medias | T13 |
| A3 | Arranque sin internet con turno abierto y lease válido | Opera normal, indicador "sin conexión, guardando local" | T6, T13 |
| A4 | Arranque sin internet con lease vencido | Bloqueo de ventas, el turno queda en solo lectura para arqueo/export | T13 |
| A5 | La red se cae entre el cobro y el guardado local | La venta se persiste local primero; el envío es posterior | T4, T6 |
| A6 | La red se cae después de enviar y antes de la respuesta | Idempotencia por `client_order_id`; el reintento devuelve la orden existente | T7, T9 |
| A7 | Red intermitente (sube y baja cada minuto) | Histéresis: N fallos → offline, M éxitos → online; nunca duplica | T8 |
| A8 | El servidor responde 502/503 (hay red, backend caído) | Estado degradado; las escrituras van al outbox igual que offline | T8 |
| A9 | Token expirado (401) | No es offline: intenta refresh; si falla, pide login | T8, T13 |
| A10 | El POS no tiene salida a internet pero sí al backend de la LAN | No se activa el modo offline: el backend responde | T8 |

### B. Corte de energía, crash y arranque

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| B1 | Corte de luz a mitad del guardado local | WAL + `synchronous=FULL`; la escritura es atómica o no existe | T3 |
| B2 | Corte después de imprimir el ticket y antes de persistir | Al arrancar se detecta y se bloquea hasta reconciliar el comprobante | T3, T6 |
| B3 | Corte a mitad del envío al backend (fila `syncing`) | Al arrancar se rearma a `pending` y se reintenta idempotente | T6 |
| B4 | Kill del proceso desde el administrador de tareas | Igual que B3 | T3, T6 |
| B5 | La máquina fiscal se cuelga a mitad de la factura | Comprobante parcial documentado; no se reintenta la impresión a ciegas | T9, T14 |
| B6 | Windows se reinicia por actualización del sistema | El turno sobrevive; rearma y reintenta | T6 |
| B7 | La base local se corrompe | `PRAGMA integrity_check` al arrancar; si falla, modo solo lectura + restauración de backup + aviso | T3 |
| B8 | Disco lleno | Bloqueo de ventas nuevas con aviso; nunca perder la venta en curso | T3, T10 |
| B9 | Se cierra la app normalmente sin internet | Reabrir restaura el turno exacto en el mismo punto | T3, T4 |

### C. Turno de caja y arqueo

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| C1 | Cierre de caja con pendientes de sincronizar | Bloqueado, con la lista de pendientes | T10 |
| C2 | Cierre a mitad de envío | `CIERRE_PENDIENTE`: no se vende más, solo sincroniza y reintenta | T6 |
| C3 | Arqueo con diferencia | Se registra local con observación y se sincroniza tal cual | T4, T7 |
| C4 | Apertura de turno nuevo sin cerrar el anterior | Prohibido | T13 |
| C5 | Dos terminales con la misma caja | El backend decide; la segunda recibe 409 y no abre | T9 |
| C6 | Cambio de cajero sin internet | Prohibido: el login exige red | T13 |
| C7 | Aprobación de cierre por supervisor | Requiere internet; sin red queda pendiente de aprobación | T9 |
| C8 | Traspaso de efectivo entre cajas offline | Prohibido | T10 |
| C9 | Z impreso y no registrado por caída de red | Queda en `fiscal_z_pending`; se sube antes del cierre | T7, T9 |
| C10 | Se pierde el Z físico | Recaptura desde la lectura de la máquina | T9, T14 |

### D. Venta, cobro y vendedor

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| D1 | Cobro mixto multimoneda offline | Usa la tasa congelada al abrir turno | T4 |
| D2 | La tasa cambia a mitad del turno | Se mantiene la congelada; la diferencia se audita al sincronizar | T4, T7 |
| D3 | Descuento sobre el límite permitido offline | Bloqueado o requiere PIN de supervisor | T10, T13 |
| D4 | Venta a crédito offline | Bloqueada: el límite no es verificable | T10 |
| D5 | Anulación de una venta ya facturada offline | Nota de crédito al reconectar; nunca anular en local | T10 |
| D6 | Devolución offline | Se encola como solicitud, no se aplica sola | T10 |
| D7 | Controlado con stock efectivo 0 | Bloqueado antes de cobrar | T5 |
| D8 | Producto escaneado que no está en el catálogo local | No se agrega a ciegas: aviso y búsqueda forzada | T5 |
| D9 | El precio del server cambió mientras estaba offline | Se respeta el precio cobrado y se audita la diferencia | T7 |
| D10 | Cliente nuevo creado offline | Se sincroniza; documento duplicado → bandeja | T4, T7 |
| D11 | La base local no puede persistir la venta | La venta no se cobra: se bloquea antes | T3, T10 |
| D12 | El mismo cajero cobra dos veces el mismo carrito (doble clic) | Un solo envío: la clave de la orden es la misma | T4, T6 |

### E. Inventario

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| E1 | Stock local 0 y el anaquel tiene producto | Venta permitida con confirmación explícita y conteo pendiente | T5 |
| E2 | Al sincronizar el server no tiene stock | Se aplica con negativo auditado (S11) | T5, T7 |
| E3 | Otra caja vende el mismo lote mientras estoy offline | El delta MQTT baja el stock efectivo local en vivo | T12 |
| E4 | Broker MQTT caído | Sin efecto en la caja; el refresco sigue por HTTP | T12 |
| E5 | Import de precios y stock en el ERP mientras el POS está offline | Reconciliación al volver; el negativo y las diferencias se auditan | T7 |
| E6 | Lote vencido detectado con la fecha local | Se aplica con bandera de incidente sanitario y reporte | T5 |
| E7 | El stock efectivo llega a 0 durante el turno | Aviso visible y confirmación por venta; controlados bloqueados | T5, T10 |

### F. Actualización del ejecutable

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| F1 | Update disponible con turno abierto y outbox con pendientes | Se difiere hasta cerrar turno y vaciar el outbox | T11 |
| F2 | Corte de luz durante la descarga del update | Se reintenta al arrancar; el turno no se toca | T11 |
| F3 | El update trae una migración de la base local | Backup previo obligatorio y verificación posterior | T3, T11 |
| F4 | Rollback a una versión más vieja que la base local | Bloqueado por `schema_version` | T3, T11 |
| F5 | El bucket o el servidor de updates está caído | La caja sigue operando; el estado mostrado es "sin conexión", nunca "al día" | T11 |
| F6 | Dos versiones distintas en la misma farmacia | `min_app_version` en el lease corta la vieja | T13 |

### G. Plataforma y mismo código

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| G1 | Deploy web | Cero modales de escritorio, cero bandeja local, cero banner de sync | T2, T10 |
| G2 | Build desktop | Cero banner de service worker | T2, T10 |
| G3 | Un navegador con `__TAURI__` inyectado a mano | El modo offline no se activa: lo decide el sidecar, no el WebView | T2, T8 |
| G4 | El bundle web no debe cargar SQLite | El módulo offline se importa solo cuando la capacidad está activa | T2, T8 |

### H. Seguridad y datos

| ID | Caso | Comportamiento esperado | Task |
| --- | --- | --- | --- |
| H1 | Reloj del sistema adelantado para extender el lease | `server_time_seen` + contador monótono lo impiden | T13 |
| H2 | Copia de la base local a otra máquina | El lease está firmado y atado a `terminal_id` + `pharmacy_id` | T13 |
| H3 | Robo de la PC con datos de clientes | Base cifrada en reposo | T3, T13 |
| H4 | Agente sin permiso abre la bandeja | Gate por permiso; solo supervisor resuelve conflictos | T10 |
| H5 | PIN de supervisor adivinado por fuerza bruta | Bloqueo por intentos y registro de auditoría | T13 |

## Entrega

La rama `feat/pos-offline-desktop` acumula ~19.000 líneas en 31 commits: es demasiado
para una sola revisión. Al publicar se corta en PRs encadenados, en este orden
(cada uno compila y pasa sus tests por separado):

1. Plataforma y descarga web (T2, T16) — `cfb4082`
2. Persistencia local SQLite (T3) — `d8b54e9`
3. Repositorios + outbox (T4, T6) — `ae6fcf6`
4. Stock + motor de sync (T5, T7) — `79ef287`
5. Portero offline + ruta (T8) — `9ba87c4`
6. Superficies de UI (T10) + cierre bloqueado — `a88b07d`, `86d64c0`, `6de2903`
7. Lease, deltas MQTT, transporte y Z (T13, T12, T18) — `04d1689`, `3dab451`, `f42a01b`, `089f5a7`
8. Conteo de lotes negativos (T19) — `2d8809b`
9. Shell Tauri + iconos + release (T11, T15, T17) — `b917d2e`, `cc80a31`
10. Documentación y runbook (T1, T14) — `b9523d1`
11. Salidas legales de la bandeja (T20) — `cfb04ad`, `dfb330f`
12. PIN offline (T21) y aprobación de supervisor verificada — `6ea6813`, `7532709`
13. Reabrir el turno, catálogo local y compuertas de venta (T24, T25, T26) — `0cd1729`, `b335a2f`, `90b008b`
14. Cierre, arqueo, Z offline y nota de crédito (T27) — `52d36c4`
15. 5xx a la cola, 201 local, conteo de negativos y tasa congelada encolada (T28) — `d7be27b`, `2fb2182`
16. Arranque robusto: integridad, backup, disco, intención de venta (T29) — `d81f658`
17. Seguridad: lease atado, reloj monótono, permisos de bandeja y PIN del agente (T30) — `5c3cf28`, `6c0bc29`
18. Updates diferidos, `min_app_version` y ancla del lease (T31) — `6e35a08`
19. Casos restantes: primer arranque, cierre pendiente, descuento, recaptura, auditoría de catálogo, vencidos y 409 de dos terminales (T32, T33) — `c97beb1`, `affc86d` + backend `08c089df`
20. Cableado de producción: conteo de lotes, tasa offline y permisos Tauri del updater — `db30523`

Nota de base para publicar: la rama `feat/pos-offline-desktop` está apoyada en 15
commits locales ajenos a la feature que no están en `origin/master` (panel/perf,
facturas, fiscal, mqtt). Para que el PR lleve sólo el POS offline hay que
rebasear sobre `origin/master` (o cortar una rama nueva con los 44 commits de la
feature, `cfb4082^..HEAD`); el backend suma 7 commits sobre `origin/dev`.

El backend (`feat/pos-offline-backend`, 4 commits) va como PR propio en
`Backend-administrativo`.

Los commits nuevos de T20 (salidas legales de la bandeja) y T21 (PIN offline)
entran al corte en el slice 6 (superficies de UI, bandeja) y en el slice 7 (lease
firmado); la documentación se suma al slice 10.

## Log

- **L1** (solicitud original, literal):
  > "Necesito que vayas a un proyecto que se llama restaurante proyectos personales que va a sacar de ahí tenemos una implementación ahí de Ty utiliza Tauri para hacer la compilación a un ex que necesito que analizes como él hizo todo es decir, utilizo tau y utilizó el paquete de actualización y la preparación del bocket y armato la configuración para del bucket donde se van a subir las actualizaciones las actualizaciones como se maneja y pero claro me imagino que lo tienes que aparte tienes que hacer en la parte del backend que lo que se quiere se quiere con una versión offline y una versión web pero con el mismo código que cuando se detecte que está en versión web no va a activar esta característica y cuando sea un excess si lo vas a activar que lo que se quiere que sea offline es decir que si una porque se fue la se fue por ejemplo el internet y se trató de lanzar una orden esa orden se guarde local abrazo un modal arriba pequeño y digas mira la orden se guardó local cuando hay internet se sincroniza es decir se después se manda el backing cosas de esa manera se quieren hacer que se guarde por un breve periodo de tiempo el inventario en manera local para que lo tengas cargado claro tomando en que se esté sin tomando en cuenta de que es este después se sincronice con los demás inventarios a través de mqtt y como también tomar en cuenta de que este se tiene que abrir con internet para que se cargan los productos se cargue el agente y que también desde ese punto de abre hasta el traspaso para el proyecto de traspaso se tiene que hacer con internet o por menos el cierre de caja para que para que y almacenar cada una de las operaciones para que porque al final el agente tiene que tiene un cierre de cada marqueo y ese arqueo tú lo tienes que tener en local me tienes si no internet mira tengo todo desde comencé porque a lo mejor tuviste un rato internet y después se hubo pero esa primera venta lo mismo no almacenate por lo cual tienes que almacenar todo en ese turno esa persona hasta que cierre la caja me entender para que puedas hacer un arqueo de caja eso es lo que se quiere se quiere una versión offline de que nos permita trabajar sin internet y después te sincronice cuando hay internet que necesito que haga aparte de todo lo que he dicho toma más consideraciones que tú creas convenientes para el completo funcionamiento porque a lo mejor me faltó yo sé que principalmente son las órdenes y el inventario que se mantenga local por si se va y después se inventario se tiene que sincronizar con los demás y meter y con el backend para saber cuántos productos hay en el inventario pero también quiero que tome en cuenta que bueno a lo mejor se me fueron algunas cosas y tengo que tomar otras otras otras cosas en cuenta nada no nada más almacenar eso sino otras cosas entonces necesito comenzar esa planificación claro tomando en cuenta de que este mismo código es el que va para web y para esto nada más que se van a activar este diferentes funcionalidades cuando es web y cuando es de esto me voy a entender porque si es ,claro toma en cuenta de que por ejemplo si estoy en la web no me va a mostrar modales que a lo mejor si se abren en en en el en el formato desktop me entiende entonces esas son cosas que tengo que tomar en cuenta quiero quedarme una buena planificación a lo mejor cosas que me pase y tomar y abarcar todos los casos que puedan suceder esa versión offline que se debe sincronizar con las otras con los otros inventarios y con el backend."

- **L2**: plan de diseño escrito en `docs/planificacion-modo-offline-desktop.md`; se agrega la comparativa de base local (JSON, SQLite, SurrealDB) y se elige SQLite en WAL escrito solo por el sidecar.

- **L3**: D3 revisada. Rechazar una venta ya cobrada rompe caja, libro de ventas y arqueo a la vez: el Z de la máquina fiscal ya la cuenta y no hay nota de crédito posible sin venta de origen. Además, stock del sistema desactualizado no implica que el producto no existiera. D3 final: aceptar la venta con stock negativo auditado, con guardas anti venta fantasma y conteo obligatorio antes del cierre.

- **L4** (autorización de implementación, literal):
  > "bueno continúa bueno ya dale play continúa hazlo todo comienza a hacer todo esa versión offline pero quiero acuérdate creo principal que el web y el de estos van a funcionar los mismos ... lo único que la con una se va a activar una cosa y con otros no ahora yo quiero saber si toma en cuenta todo caso que a lo mejor no abordé que me hagan falta tomando el rol de la de la gente del vendedor toda la información que necesito con cierre de caja si no internet si hubo internet todo ese tipo de cosas que si cierro y abro la aplicación por ejemplo si me cerró la aplicación la necesito la puedo la necesito volver a abrir y no hay internet pero van a estar almacenando necesito que si hayas tomado todos los casos y además y viste todo lo que pudo lo todo todo lo que puede haber pasado todo lo que pueda pasar en el caso de un cajero mira se fue la luz salió la me salió el aplicativo necesito entrar los mil casos que pueden pasar los tomates en cuenta si los tomate en cuenta continúa y ya comienza a hacer todo lo todas las funciones todo lo que tengas que hacer para offline"

- **L5** (branding y descarga, literal):
  > "y toma en cuenta que va a ser igualito que en el administrador de farmacia de igualito que en el aplicativo de restaurante utiliza el logo de Mara, busca el logo que por ahí debe estar, lo utilizas para el ejecutable y para que para el instalador, cuando yo instale eso, salga el símbolo de Mara. Otra cosa más que en la página web, cuando yo lo puedo descargar, igual que en el restaurante, sabes que tenés el login y abajo tú puedes hacer esa descarga de ese instalador. También lo quiero igualmente así, en el, en el en el, aquí en el RP, pues que salga abajo, que puedes cargarlo cuando sea web. Si es de esto, no, no se puede descargar, pues, nada más desde el web, pero más o menos como está en el de ese aplicativo de restaurante, es para que lo tomen en cuenta también."
  Origen de los assets: `public/mara-icon.svg` (320x320, cuadrado, fondo oscuro), ya usado por el ERP en `app/layout.tsx:27-28`. T15 lo convierte en `.ico`/`.icns`/PNG con `tauri icon` en T11.

- **L6** (script de release, literal):
  > "y toma en cuenta de ser el tiene el restaurante tiene un tiene un script para correr para crear la nueva versión y subirla de una vez el red haz un script equivalente y colocalo en este repo claro que después yo tenga que inyectarles las credenciales pues en archivo punto emp donde están las credenciales de de clofer y bueno desde ahí él se alimenta y la sube de una sola vez para que subirlo también automático si queremos subir nosotros propiamente"
  Implementado en `scripts/release-desktop.sh`: version semver, bump en `tauri.conf.json`+`Cargo.toml`, build NSIS (cargo-xwin en Linux), firma minisign obligatoria, subida a `desktop/` con instalador versionado inmutable, `latest.json` (web), `updater.json` (updater nativo), canal `stable|beta` y `--rollback <version>`. Credenciales por `.env` (`R2_ACCOUNT_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, opcional `R2_PUBLIC_BASE_URL`), nunca impresas. Bloquea republicar una version existente.

- **L7** (sincronizacion del Z offline, literal):
  > "En el caso de que existe offline un reporte Z y no puede llegar al backend después, cuando haya Internet, se va a sincronizar ese reporte Z a la máquina fiscal ejemplo. Y ya abarca otros casos los otros modos de facturación."
  Se agrega **S15** y **T18**: el Z capturado sin red viaja en la cola con su lectura de maquina y se sube al reconectar en los tres origenes del backend (`maquina_fiscal`, `pos80`, `libro`), siempre despues de las ventas y antes del cierre.

- **L8** (retoma de deudas, literal):
  > "Estoy retomando el POS offline de Mara. Leé primero odd/tasks/pos-offline-desktop.md (specs S1-S15, tareas T1-T19, matriz de 60 casos borde, sección Entrega con el corte en 10 PRs) y docs/pos-offline-operacion.md (runbook). El diseño está en docs/planificacion-modo-offline-desktop.md. Estado: la rama feat/pos-offline-desktop (ERP, 37 commits, ~250 tests offline) y la rama feat/pos-offline-backend en el worktree /home/enzo/medizin/Backend-administrativo-worktrees/pos-offline (6 commits) están sin pushear y sin PR. Todo lo funcional está implementado; lo que queda es la lista de deudas de docs/handoff-pos-offline.md (§ Deudas). D1 (sync runner), D8 (terminal) y D10 (backup) ya están resueltas. Seguí por D2 (salidas legales de la bandeja), D3 (PIN offline), D5 (credenciales MQTT por terminal) y D7 (build Windows). Corré los tests con TMPDIR=/var/tmp (el /tmp de la máquina se llena). No pushees ni abras PR sin que te lo pida. Todo lo escrito se lee en español; los artefactos técnicos (código, commits) van en inglés. Si querés que la sesión nueva arranque directo por el .exe de Windows (D7), agregale al final: "Empezá por D7: tauri build --target x86_64-pc-windows-msvc --bundles nsis con cargo-xwin, y probá el sidecar en runtime.""

- **L9** (decisiones del humano para D2 y D5, literal):
  > "1. D2 — El backend no tiene rutas para 'Completar' ni 'Sustituir' (solo existe POST /admin/notas-credito para anular con devolución). ¿Qué debe hacer 'Completar' sobre una venta en conflicto? — Reintentar el envío de la misma orden
  > 2. D2 — 'Sustituir producto' cambia una línea de una venta cuyo ticket ya se imprimió. ¿Cómo se resuelve? — Solo si no hay comprobante fiscal
  > 3. D5 — ¿Qué permite tu broker MQTT hoy para emitir credenciales de solo lectura por farmacia/terminal? — EMQX con API REST de administración

- **L10** (decisión MQTT, literal):
  > "Las credenciales de M Q T debía estar en el accidente internamente"
  Respuesta elegida: "Quedan en el .env del sidecar, como hoy". El POS sigue leyendo `MQTT_URL`, `MQTT_USERNAME` y `MQTT_PASSWORD` del entorno del sidecar en la máquina del POS; no se emiten credenciales por terminal. Se reescribe **S19**, **T22** queda descartada y D5 de `docs/handoff-pos-offline.md` sigue abierta por decisión, con criterio de cierre: emitir el usuario de solo lectura por farmacia al abrir turno el día que se deje la credencial compartida por entorno.

- **L11** (evidencia del build Windows, D7): `tauri build --target x86_64-pc-windows-msvc --bundles nsis` con `cargo-xwin` produjo `mara-pos.exe`, `Mara POS_1.0.0_x64-setup.exe` (15 MB) y la firma del updater. El sidecar empaquetado arranca en loopback y responde la ruta local reservada (401 sin sesión); sin wine no se ejecutó el binario. Nota de build: exportar `TAURI_UPDATER_PUBKEY` antes del build (el hook `beforeBuildCommand` corre después de que Tauri leyó la config) o repetir el build. La pubkey real y el `.env` de R2 siguen siendo del humano."

- **L13** (autorización de la ronda de correcciones, literal):
  > "Sí, arranca con todo, no me preguntes, dale play hasta terminar todo lo que estés, todo, todo, todo, todo."
  Origen: auditoría de los 63 casos borde (16 cubiertos, 29 parciales, 18 no cubiertos) y prioridades 1 a 7 de la recomendación. T24-T31 cubren S21-S28.

- **L12** (review nativa del slice T20, evidencia): la review nativa de `cfb04ad` (lineage `review-6005ce6b75996012`) devolvió 6 hallazgos severos: autorización de la bandeja sin verificar turno/permisos, idempotencia de la nota de crédito (marcador local escrito después del POST y `numero_control` por reloj), `payments` sin recalcular en la sustitución y la venta anulada que seguía ofreciendo `Completar`. Los cuatro se corrigieron en `dfb330f` (suite offline 302/302, `tsc` limpio); la corrección supera el presupuesto nativo de 200 líneas de diff, así que el lineage quedó en `correction_required` sin plan de corrección aceptable: hay que liberarlo (autorización humana) y revisar candidatos más chicos.

- **L14** (resultado de la auditoría de casos borde): de los 63 casos de la matriz, **16 cubiertos, 29 parciales y 18 no cubiertos**. Las brechas se agruparon en las prioridades 1 a 7 de la recomendación, que se convirtieron en T24-T31 (specs S21-S28); T32 y T33 completaron los huecos que quedaron abiertos al cablear las compuertas (primer arranque offline bloqueado, `CIERRE_PENDIENTE`, tope de descuento offline, recaptura del Z, auditoría del cambio de catálogo y lotes vencidos marcados al cobrar).

- **L15** (cierre de la ronda): cada tarea T24-T33 cierra su spec — T24 S21, T25 S22, T26 S23, T27 S24, T28 S25, T29 S26, T30 S27, T31 S28, con T32 y T33 sumando los huecos de S21-S24 y S22-S23. Queda **abierta** la parte de UI de E6: el aviso sanitario de lote vencido lo devuelve el sidecar y queda persistido en la orden, pero la UI de escritorio no lo renderiza ni la bandeja lo cuenta. Las deudas restantes (H3 cifrado en reposo, E6 UI, C5 integración contra SurrealDB, H4 residual de PIN de supervisor, C7 aprobación pendiente local y la señal de auditoría de negativo en el estado de orden del backend) están en `docs/handoff-pos-offline.md` § Deudas. Rama sin pushear y sin PR.
