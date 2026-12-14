# Planificación: POS offline para desktop (mismo código que web)

> Estado: **borrador de planificación** (no hay implementación). Decisiones abiertas al final.
> Alcance: `ERP_medizin_web` (Next.js) + `Backend-administrativo` (Rust/Actix) + `service_fiscal` (servicio fiscal local) + `mqtt-broker`.
> Referencia de empaquetado: el proyecto `restaurante` (`~/proyectos personales/restaurante`), que ya tiene Tauri v2 + updater + bucket R2 funcionando en producción.

---

## 1. Objetivo

Una sola base de código para dos modos de entrega:

- **Web** (como hoy, Vercel + backend remoto): sin funcionalidad offline, sin modales de escritorio.
- **Desktop** (`.exe` Windows instalable, Tauri): con **modo offline** activo.

El modo offline debe permitir **seguir operando el turno de caja sin internet**:

1. La venta se guarda local y se avisa con un modal/toast pequeño: *"La orden se guardó local. Se sincroniza al volver el internet."*
2. Al volver la conexión, se sincroniza contra el backend (pipeline real de venta, factura, cobro, caja).
3. El inventario se mantiene cacheado localmente por un período corto, se descuenta localmente y se reconcilia con el backend y con otras farmacias (MQTT).
4. Se acumula todo el turno localmente (ventas, cobros, movimientos de caja, arqueo) para poder **cerrar caja con arqueo íntegro**.

### 1.1 Reglas duras del negocio (fijadas por el usuario)

| Regla | Implicación técnica |
| --- | --- |
| La apertura de caja exige internet | El modo offline solo se habilita con un **lease de turno** emitido por el backend. |
| El cierre de caja exige internet | El cierre es el último evento del outbox; con pendientes > 0 el turno no cierra. |
| Todo el turno debe quedar local para el arqueo | Libro local de movimientos de caja (`cash_movement_local`), no solo órdenes. |
| El inventario se sincroniza entre farmacias | El backend sigue siendo el único que escribe stock; MQTT es notificación, no escritura. |
| Web y desktop, mismo código | Un único módulo de capacidades decide qué se activa. Cero bifurcación de pantallas. |

---

## 2. Línea base: qué existe hoy (con evidencia)

### 2.1 Patrón desktop del proyecto `restaurante` (a replicar)

| Pieza | Cómo está resuelto | Evidencia |
| --- | --- | --- |
| Empaquetado | Tauri v2, targets `nsis`/`appimage`/`deb`, `createUpdaterArtifacts: true` | `restaurante/src-tauri/tauri.conf.json:41-46` |
| Instalador Windows | NSIS, `installMode: "currentUser"`, `webviewInstallMode: downloadBootstrapper` | `tauri.conf.json:55-61` |
| Updater | `tauri-plugin-updater` + `tauri-plugin-process`, pubkey minisign embebida | `tauri.conf.json:28-38`, `src-tauri/src/lib.rs:27-28`, `capabilities/default.json:10-11` |
| Endpoints del updater | LAN primero (`192.168.2.250`, `192.168.100.250`), después público | `tauri.conf.json:32-36` |
| Manifiesto | `/api/desktop/updater` reescribe la URL al proxy LAN si el host es privado | `backend/src/features/system/desktop-updates.routes.ts:206-231`, `:189-201` |
| Bucket | R2, prefijo `desktop/`: `updater.json`, `latest.json`, `setup.exe`, `setup-<sha>.exe` | `scripts/release-desktop.sh:59-95` |
| Firmado | clave en `~/.tauri/*.key`, `.sig` obligatoria, `TAURI_SIGNING_PRIVATE_KEY` = contenido | `scripts/release-desktop.sh:31-51` |
| CDN vs proxy | cliente de internet recibe 302 al CDN; cliente LAN recibe stream por el backend | `desktop-updates.routes.ts:252-272` |
| UI de actualización | modal con progreso + botón manual "Buscar actualización" | `frontend/src/components/UpdateNotificationModal.tsx:13-36`, `Layout.tsx:309-335` |

**Defectos del patrón a NO copiar:**

1. `handleCheckUpdate` traga el error y devuelve `false` → en un POS offline o con el servidor caído muestra **"Al día"** (`restaurante/frontend/src/App.tsx:85-92` + `Layout.tsx:322-328`). En un POS eso es mentira operativa: hay que distinguir *sin conexión* de *no hay actualización*.
2. El check corre a los 1,5 s del arranque (`App.tsx:96-104`), sin mirar si hay trabajo pendiente.
3. Un solo canal de release: una versión mala se propaga a todas las cajas sin rollback selectivo.
4. Sin guarda de "no actualizar con turno abierto".

### 2.2 Estado del ERP de Medizin

| Aspecto | Hoy | Evidencia |
| --- | --- | --- |
| Frontend | Next.js 16 App Router, `output: "standalone"`; zustand + axios | `next.config.ts:19-24`, `modules/core/api/client.ts:21` |
| Puerto único de API | **Sí**: todo pasa por `axios.create({baseURL:"/api/proxy"})` | `modules/core/api/client.ts:21,38-70`, `app/api/proxy/route.ts:44-56` |
| Excepciones al puerto único | `currency.store.ts:53`, `cashier-accountant.service.ts:255`, `auth.services.ts:74`, `fiscal-printer-client.ts:142` (fetch directo a `127.0.0.1:8000`) | ver §2.2 |
| Dependencias server-only en POS | **Ninguna**: `caja-ventas`, `cierre-caja`, `registro-ordenes` son `"use client"`; no hay `getServerSideProps` | exploración: `app/(secciones)/(general)/caja-ventas/page.tsx:1` |
| Auth | next-auth JWT, cookie httpOnly, access token 5 min + refresh | `modules/core/auth/auth.config.ts:95-136` |
| Venta | `POST /admin/Orders/insertorder?sesion_caja_id=`, body `Vec<ModelOrder>`; **pipeline desacoplado** (la venta se persiste antes) | `insert_orders.rs:100-155`, `use_cases.rs:595` |
| Stock insuficiente | **No hay error HTTP**: llega async como `PipelineFailed` + `reason_code="rejected_no_stock"` con HTTP 200 | `pipeline.rs:728-733,800-812` |
| Idempotencia | **No existe** `client_order_id`. Solo la clave de registro `ORD-<ULID>` generada por el cliente | `current-order.store.ts:60-66`; `insertorder` no reintenta (`:140-143`) |
| Número de control fiscal | Lo **posee la máquina fiscal**; el POS imprime vía `service_fiscal` y el backend persiste `numeroControlInterno`+`serieFiscal` verbatim. `SIMPLE-<n>`/`POS80-<n>` sólo los asigna el backend | `pipeline.rs:364-397`, `:306-312`, `fiscal-printer-client.ts:185` |
| Z / libro de ventas | POS imprime Z local → sube lectura de máquina → registra Z → `libro_ventas_operacion` | `fiscal-z-report.service.ts:485,507`, `z_reports_impl.rs:1755` |
| Caja | `POST /admin/sesiones/apertura {caja_id}` → id; `GET /admin/sesiones/activa`; toda venta lleva `?sesion_caja_id=` | `sesiones.rs:35,106`, `cashier-workflow.store.ts:401` |
| Arqueo | `POST /admin/arqueos` con `conteo_fisico` = **totales por método/moneda** (sin denominaciones) | `transacciones.rs:136`, `dto.rs:513` |
| Cierre | `POST /admin/sesiones/cierre {caja_id, conteo_fisico, abrir_nuevo_turno...}` → `estado_cierre=Pendiente` → aprobación | `sesiones.rs:69`, `sesion_impl.rs:317-362`, `cierres.rs:111` |
| Offline hoy | **No existe**: sin Tauri, sin service worker real, sin IndexedDB, sin cola, sin `navigator.onLine` | grep completo: 0 coincidencias |
| Impresión de tickets | La cola de impresión vive en el backend (`printJobs`) | `restaurante/backend/src/features/printing/routes.ts:71` (patrón); en Medizin el POS58 es bridge local |

**Consecuencia clave:** la venta offline **no necesita reimplementar la lógica de venta**. El body que el POS ya construye (`ModelOrder`) es exactamente lo que el backend acepta. El trabajo es de **transporte, cola, idempotencia y verdad local**, no de dominio.

---

## 3. Modos de operación

Cuatro estados explícitos, decididos por **sondas activas**, nunca por `navigator.onLine`:

```mermaid
stateDiagram-v2
    [*] --> ONLINE
    ONLINE --> DEGRADADO: N fallos consecutivos o latencia > 5 s
    DEGRADADO --> ONLINE: M éxitos consecutivos
    DEGRADADO --> OFFLINE: backend inalcanzable (timeout/DNS/reset)
    OFFLINE --> SINCRONIZANDO: sonda de salud OK
    SINCRONIZANDO --> ONLINE: outbox vacío o sólo pendientes no bloqueantes
    SINCRONIZANDO --> OFFLINE: falla de red
    ONLINE --> CIERRE_PENDIENTE: cierre emitido sin ack
    CIERRE_PENDIENTE --> ONLINE: cierre confirmado y aprobado
```

Reglas:

- **ONLINE**: comportamiento actual sin cambios.
- **DEGRADADO**: se sigue escribiendo contra el backend, pero las operaciones no críticas van al outbox para no bloquear la caja. Timeout corto (3–5 s) y reintento en background.
- **OFFLINE**: solo se permite operar con **lease de turno válido** (§9). Toda escritura va a SQLite + outbox.
- **CIERRE_PENDIENTE**: el turno ya no admite ventas nuevas; solo sincronización y reintento de cierre. Es el estado que protege la integridad del arqueo.

`navigator.onLine` puede usarse únicamente como pista para *adelantar* la sonda, jamás como fuente de verdad: miente en LAN sin salida a internet y no detecta un backend caído.

---

## 4. Estrategia "mismo código": tres opciones

| Opción | Cómo | Pro | Contra |
| --- | --- | --- | --- |
| **A. Export estático** | `output: "export"` en build desktop, WebView carga archivos locales, llamadas directas al backend vía plugin HTTP de Tauri | Instalador mínimo (~15 MB + binario Tauri) | Mata `next-auth` y `/api/proxy` en desktop → hay que reescribir auth y transporte con adaptadores separados; pierde cualquier server-side futuro; obliga a duplicar el transporte |
| **B. Sidecar Next standalone** (recomendada) | Tauri arranca un proceso Node con `.next/standalone` en `127.0.0.1:<puerto>`; el WebView carga `http://127.0.0.1:<puerto>` | **Cero refactor de auth/proxy**: next-auth sigue con cookie httpOnly y mismo origen. El fallback offline vive en el proxy (TypeScript, compartido con web). `output: "standalone"` ya está configurado. SQLite la escribe el sidecar: **un solo escritor** | Instalador más grande (~120–160 MB con Node); ciclo de vida del sidecar (crash, puerto, health); el updater debe reemplazar frontend + sidecar juntos |
| **C. WebView contra la web pública** | Tauri carga la app desplegada | Trivial | **No es offline**. Descartada. |

**Decisión propuesta: B.**

### 4.1 Arquitectura resultante

```mermaid
flowchart LR
    subgraph PC["PC de caja (Windows)"]
        T[Tauri shell<br/>updater · bridges · logs] -->|spawn + health| S[Sidecar Next standalone<br/>127.0.0.1 auto]
        W[WebView2] -->|HTTP same-origin| S
        S -->|WAL| DB[(SQLite<br/>%APPDATA%/pos.db)]
        S -->|127.0.0.1:8000| F[service_fiscal<br/>máquina fiscal]
        S -->|TCP 9100| P[Impresora POS58]
        S -.->|solo lectura| M[(MQTT<br/>inventario)]
    end
    S -->|HTTPS · si hay red| API[Rust Actix<br/>/admin]
    API --> SD[(SurrealDB)]
```

El fallback se implementa extendiendo `app/api/proxy/route.ts`:

```
POST /api/proxy
  1. si offline.enabled && outbox cubre la ruta → resolver local (SQLite) y responder 200
  2. intentar upstream con timeout corto
  3. si escribe y falla por red   → append al outbox + respuesta optimista
  4. si es lectura y falla por red → servir de la caché local
  5. si upstream responde 4xx/5xx → propagar (nunca tratar como "offline")
```

Esto preserva el puerto único existente. En web, `offline.enabled = false` y el módulo no se importa (import dinámico tras el flag), así que el bundle web no cambia.

### 4.2 Runtime del sidecar

- **Node 22 LTS + `better-sqlite3`** (prebuilt para `win32-x64`, sin compilar): camino seguro para Next 16.
- Alternativa a validar en Fase 0: **Bun + `bun:sqlite`** (SQLite nativo en el runtime, sin módulos nativos). Si funciona con Next standalone, el instalador baja ~50 MB. Criterio: si `next start` bajo Bun falla en alguna ruta del POS, se queda Node.

---

## 5. Base de datos local: comparativa y decisión

Criterio rector: **una venta es una transacción** (orden + ítems + pagos + descuento de stock + movimiento de caja). Si eso no es atómico, un corte de luz a mitad de venta deja el turno descuadrado y el arqueo miente.

| Base | Atomicidad multi-tabla | Durabilidad ante corte | Consultas para arqueo/reportes | Peso / complejidad | Acceso desde el sidecar | Cifrado en reposo | Madurez en POS | Veredicto |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **SQLite (WAL)** | **Sí**, una tx real | **Alta** (`synchronous=FULL`) | SQL completo (joins, group by) | 1 archivo, ~2 MB | `better-sqlite3` / `bun:sqlite`, **un solo escritor** | SQLCipher (build `multiple-ciphers`) | Muy alta | **Elegida** |
| SurrealDB embebido (surrealkv) | Sí | Alta | SurrealQL (igual que el server) | Binario y engine grande; acopla la versión con el server | crate `surrealdb` embebido (compila lento, ~+100 MB) | No nativo | Baja para esto | Descartada ahora |
| IndexedDB | Parcial (tx por store, sin joins) | **Débil** (eviction, crashes) | Índices manuales, sin joins | 0 (nativo del WebView) | Solo desde JS del WebView | No | Media (web) | Descartada como principal |
| JSON plano | **No** | **Muy débil** (corrupción total) | No | 0 | Trivial | No | Baja | Solo para flags/config |
| PGlite (Postgres WASM) | Sí | Media (WAL en OPFS) | SQL | ~3 MB WASM, una conexión | `@electric-sql/pglite` | No | Media | Alternativa si se quisiera Postgres local |

**Decisión propuesta: SQLite en modo WAL, escrito exclusivamente por el sidecar.**

Razones:

1. **Integridad del turno**: la unidad atómica es "venta completa". Sin transacciones fuertes el arqueo no es defendible.
2. **Un solo escritor**: el WebView nunca abre la DB. Elimina bloqueos y corrupción por concurrencia.
3. **Cero módulos nativos problemáticos**: `better-sqlite3` tiene prebuilds para `win32-x64`; `bun:sqlite` no necesita nada.
4. **SQL sirve para el arqueo**: sumas por método/moneda, conciliaciones y reportes del turno salen en una consulta, no en JavaScript.
5. **Descartado JSON** para datos de negocio: un corte de energía a mitad de `writeFile` pierde el turno entero.
6. **Descartado SurrealDB embebido** hoy: duplica motor y semántica, encarece el instalador y el build, y abre una divergencia silenciosa con el SurrealDB real (mismo lenguaje, distinto engine). Se puede reconsiderar si en el futuro se quiere reutilizar las consultas del backend tal cual — no es el cuello de botella actual.

### 5.1 Esquema propuesto

```sql
-- identidad y licencia de turno
terminal(id PK, pharmacy_id, group_id, caja_id, fiscal_serie, created_at)
session_lease(sesion_caja_id PK, caja_id, agent_id, pharmacy_id, serie_fiscal,
              opened_at, expires_at, max_offline_hours, signature, status,
              saldo_teorico_apertura, server_time_seen)
agent_cache(id PK, name, role, permits_json, pin_hash, cached_at)

-- caché de catálogo e inventario (TTL)
product_cache(product_id, pharmacy_id, lote, bar_code, name, price, base_price,
              stock_server, stock_server_at, synced_at, ttl_at,
              PRIMARY KEY (product_id, lote))
stock_movement_local(id PK, product_id, lote, delta, reason, order_id, created_at, synced_at)

-- ventas locales: payload_json es el body exacto de ModelOrder
order_local(id PK,                        -- ORD-<ULID>: también es la clave de idempotencia
            sesion_caja_id, agent_id, total, currency, rate,
            fiscal_numero_control, fiscal_serie,
            device_time, server_time,
            status,                       -- draft|pending|syncing|synced|synced_incident|conflict|rejected
            payload_json, attempt_count, last_error, created_at)
order_item_local(order_id, product_id, lote, qty, price, total)  -- para reportes locales rápidos

-- caja del turno (base del arqueo)
cash_movement_local(id PK, sesion_caja_id, order_id, tipo, metodo, moneda,
                    monto_original, monto_ves, tasa, device_time, synced_at)
arqueo_local(sesion_caja_id PK, conteo_fisico_json, diferencia_json, created_at, synced_at)

-- sincronización
outbox(seq INTEGER PK AUTOINCREMENT,      -- orden FIFO estricto por turno
       kind,                              -- order.created|transaccion|arqueo|cierre|z.report
       entity_id, payload_json, depends_on, idempotency_key UNIQUE,
       state, attempts, next_attempt_at, last_error, created_at)
inbox_sync(idempotency_key PK, response_json, applied_at)   -- evita aplicar dos veces la respuesta
sync_log(id PK, at, phase, kind, payload_excerpt, outcome, error)
print_jobs_local(id PK, payload, destination, attempts, printed_at)
meta(key PK, value)                       -- schema_version, ttl, feature flags, last_full_sync
```

Invariante que se prueba: `sum(cash_movement_local) del turno == esperado del arqueo local`.

---

## 6. Inventario local

### 6.1 "Breve período" = TTL explícito, no eterno

- **Snapshot en la apertura**: al abrir caja online se descarga catálogo + stock + precios + lotes de la farmacia y se guarda en `product_cache` con `ttl_at`.
- **TTL propuesto**: por defecto hasta el cierre del turno, con refresh cada 5 min mientras haya red (configurable por farmacia). Motivo: en una farmacia el stock cambia con cada venta; un cache de 24 h es ficción.
- **Stock efectivo mostrado** = `stock_server_at − ventas locales no sincronizadas`. Nunca se muestra el valor del server sin restar lo local (si no, se vende dos veces el mismo frasco).
- **Refresco por tres vías**: (1) reconexión, (2) delta MQTT, (3) polling periódico. Cualquiera de las tres basta; MQTT caído no rompe nada.
- **Vencimiento del cache**: si el TTL expira sin red, se sigue vendiendo con el último valor conocido pero **marcado visualmente** ("inventario local, sin verificar") y con el contador visible.

### 6.2 Reconciliación con el backend

Al sincronizar una venta, el backend descuenta con su CAS. Tres resultados posibles:

| Caso | Qué significa | Acción |
| --- | --- | --- |
| Descuento aplicado | Coincide con lo local | Orden `synced`, movimiento local marcado `synced_at` |
| `rejected_no_stock` | El stock del server bajó por otra vía (otra caja, ajuste, import) | La venta **se aplica con stock negativo auditado** y va a la bandeja de inventario (§6.3) |
| Producto inexistente / lote vencido | Catálogo cambió offline | Orden `conflict` → bandeja de resolución humana |

**Política de sobreventa (D3 = aceptar con stock negativo auditado).** Si al sincronizar el backend informa que ya no hay stock, la venta **se aplica igual**: el medicamento ya salió y la plata ya está en el cajón, así que el problema es del *registro* de stock, no de la venta. El stock resultante queda negativo, marcado `origen=offline_sync`, y el ajuste que lo corrige lo hace un humano con un conteo, nunca el sincronizador.

La sincronización sigue siendo **FIFO estricto**: el stock disponible se reparte por orden real de ocurrencia y no por orden de llegada al servidor.

### 6.3 Flujo de la venta con stock insuficiente (obligatorio, dado D3)

1. **Push** de la orden; el backend aplica el descuento aunque deje el lote en negativo.
2. **Confirm** del estado real (`saleStatus`), nunca del código HTTP.
3. Se registra `inventory_conflict` con: venta, stock del server antes del descuento, delta real, terminal, cajero, `device_time` y `server_time`.
4. La venta queda `synced_incident` y entra a la **bandeja de inventario del turno**.
5. El kardex muestra el negativo con su origen `offline_sync`, para que sea visible y no un agujero.
6. **Cierre**: el negativo no bloquea el cierre por sí mismo, pero exige **conteo físico del lote** antes de cerrar. Si no hay conteo, el cierre se bloquea con el detalle.

Guardas contra el abuso (el riesgo real de aceptar negativos es la venta fantasma):

- **Stock efectivo local** = snapshot del server − ventas locales sin sincronizar. Si es 0 y no hay red, la venta pide confirmación explícita del cajero y queda marcada de origen.
- **Tope por terminal**: al superar N ventas con negativo o X % del turno, se bloquean nuevas ventas offline y se pide supervisor. El abuso tiene firma estadística, no una sola venta.
- **Reporte por cajero y terminal** de cada venta que entró en negativo.
- **Controlados** (`isControlled`): nunca negativo. El bloqueo es *antes de cobrar*, porque el libro de controlados no admite inventario negativo.

Qué **sí** se rechaza (y nunca se aplica solo):

| Caso | Acción | Por qué |
| --- | --- | --- |
| Producto o lote inexistente en el catálogo | Conflicto → bandeja, el humano sustituye y se reenvía | No hay entidad a la que atribuir el stock |
| Sesión cerrada o ajena en el server | `CIERRE_PENDIENTE` + soporte | Es un problema de estado, no de stock |

Qué se aplica **con bandera**, no con rechazo: lote vencido (bandera de incidente sanitario + reporte, la dispensación ocurrió y ocultarla es peor) y precio distinto (se respeta el precio cobrado y se audita la diferencia).

### 6.4 MQTT: notificación, no escritura

Hoy el backend **quitó** `pharmacy/+/+` de las suscripciones para que el inventario sea solo HTTP (`Backend-administrativo/src/infra/src/mqtt_services.rs:72-99`). Eso es correcto y hay que mantenerlo. Modelo propuesto:

1. El backend, **después del commit** del descuento, publica `inventory/delta/{pharmacy_id}` con `{product_id, lote, delta, stock_resultante, movimiento_id, ts}`.
2. El POS/desktop se suscribe **solo lectura** a los deltas de su farmacia y actualiza `product_cache`.
3. El desktop **nunca publica stock**. Publicar decrementos locales reintroduce el doble procesamiento y las carreras que ya se corrigieron.
4. **Credenciales por terminal** emitidas por el backend al abrir turno: usuario MQTT con ACL `read` sobre `inventory/#` de su farmacia, revocable. Nunca el password global del broker (`mqtt-broker/entrypoint.sh` lo construye desde env).
5. MQTT caído o broker caído: no es un error de caja; la caché se refresca igual por HTTP.

**Alternativas descartadas**: (a) que cada terminal publique decrementos y el backend los aplique (doble escritura, ya rechazada en el backend); (b) CRDT o last-write-wins sobre stock (el stock no es conmutativo: requiere validación de existencia y orden).

---

## 7. Sincronización

### 7.1 Outbox con orden estricto

- FIFO por `seq` dentro del turno. Nada se paraleliza: el arqueo depende del orden (ventas → transacciones → arqueo → Z → cierre).
- `depends_on` para encadenar entidades (el cierre espera todas las ventas y el Z).
- Reintento con backoff exponencial + jitter, circuit breaker, y un batch máximo configurable.
- Progreso visible para el cajero: contador `N pendientes`, última sincronización exitosa, y el detalle en bandeja.

### 7.2 Idempotencia (requiere cambio en el backend)

Hoy no existe (`insertorder` no reintenta, `:140-143`). Sin idempotencia, un reintento tras un timeout duplica la venta y descuadra el turno. Cambios necesarios:

1. `insertorder` acepta `client_order_id` (o reutiliza el `id` `ORD-<ULID>`, que ya es única): si la orden ya existe, responde **200 con la orden existente** en lugar de fallar.
2. `POST /admin/transacciones`, `/admin/arqueos`, `/admin/sesiones/cierre` y el registro de Z aceptan `client_op_id` único por farmacia.
3. Endpoint de estado: `GET /admin/Orders/por-cliente/{client_order_id}` → permite confirmar el resultado real sin adivinar.

### 7.3 Verificación del resultado real (no confiar en el 200)

El pipeline de venta es **desacoplado**: `insertorder` persiste y devuelve 200 aunque después el descuento de stock falle (`use_cases.rs:595`, `pipeline.rs:728-733`). Por lo tanto el sincronizador hace dos fases:

1. **Push**: enviar la operación (idempotente).
2. **Confirm**: consultar el estado final de la orden (`saleStatus`) y solo entonces marcar `synced`. Si queda `PipelineFailed` → `synced_incident` + bandeja.

Un `200` sin confirmación **no** es una venta sincronizada. Este es el error que hay que evitar por diseño.

### 7.4 Conflictos

| Conflicto | Detección | Resolución |
| --- | --- | --- |
| Precio cambió en el server | `price` local ≠ precio del server al sincronizar | Marcar y mostrar; la venta se respeta con el precio cobrado (ya se cobró) y se registra la diferencia |
| Producto desactivado | 4xx del backend | Bandeja: cambiar producto o anular con nota de crédito online |
| Cliente sin crédito | 4xx | Bandeja; nunca crear la deuda offline sin validar |
| Tasa R4 distinta | `rate` local ≠ tasa del server | Se respeta la tasa congelada al abrir turno; se registra la diferencia |
| Sesión ya cerrada en el server | 403 `SesionInoperable` | El turno local queda `CIERRE_PENDIENTE` y se escala a soporte |
| Reloj desfasado | `device_time` vs `server_time` > 5 min | Alerta; se ordena por `seq` local, no por reloj |

### 7.5 Qué pasa con el dinero si la PC muere

Es el escenario más caro y necesita mitigación explícita:

- `WAL` + `synchronous=FULL`, escritura con `fsync` antes de mostrar el ticket.
- **Backup automático** del archivo SQLite cada N ventas y al cerrar turno, en una segunda carpeta (y opcionalmente en un pendrive/LAN si existe).
- **Exportación de emergencia**: botón "exportar turno pendiente" (JSON firmado) que un supervisor puede subir manualmente al backend desde otra máquina.
- **Alerta bloqueante** en la UI si hay pendientes y el turno lleva más de X horas sin sincronizar.
- `print_jobs_local` imprime igual: el comprobante físico es la última copia de la venta.

---

## 8. Matriz de operaciones: qué se puede hacer offline

| Operación | Offline | Cómo / por qué |
| --- | --- | --- |
| Login de un agente | **No** | Requiere backend; sí hay re-autenticación por PIN del agente ya logueado |
| Apertura de caja | **No** | Emite el lease (§9). Sin lease no hay venta offline |
| Venta / cobro | **Sí** | `order_local` + outbox |
| Cobro mixto / multimoneda | **Sí** | Con la tasa congelada al abrir turno |
| Descuento dentro del límite | **Sí** | Límite cacheado con el rol del agente |
| Descuento sobre el límite | **No** | Requiere autorización en línea o PIN de supervisor cacheado (decisión D4) |
| Venta a crédito | **No** (recomendado) | El límite de crédito no es verificable offline. Alternativa: permitir con bandera de riesgo |
| Anulación de venta | **No** inmediata | La máquina fiscal ya emitió; se resuelve con nota de crédito al reconectar |
| Nota de crédito / débito | **No** | Numeración y asiento contable en el backend |
| Factura fiscal | **Sí, si hay máquina fiscal local** | La máquina posee el número de control; el backend lo persiste verbatim al sincronizar |
| Factura en modo `SIMPLE`/`POS80` | **No** (o reserva de bloque) | El correlativo lo asigna el backend — ver D4 |
| Impresión de ticket | **Sí** | Bridge local; cola local (`print_jobs_local`) |
| Impresión de reporte Z | **Sí** | La máquina lo emite localmente |
| Registro del Z en el backend | **No** | Se captura la lectura local y se sube al reconectar |
| Consulta de inventario/precio | **Sí** | Cache con TTL y stock efectivo |
| Cierre de caja | **No** | Regla del negocio; queda `CIERRE_PENDIENTE` |
| Arqueo (cálculo y conteo) | **Sí** | Se registra local; se envía al cerrar |
| Traspaso de efectivo entre cajas | **No** | Requiere aprobación de otro usuario |
| Aprobaciones (apertura/cierre) | **No** | Requieren supervisor en línea |
| Alta de cliente | **Sí, al outbox** | Se crea local y se sincroniza; conflicto por documento duplicado → bandeja |
| Reportes y estadísticas | **Solo del turno local** | El resto requiere backend |
| Edición administrativa de orden | **No** | Fuera de alcance offline |
| Actualización del ejecutable | **No** | Requiere internet; nunca con outbox pendiente |

---

## 9. Sesión, identidad y lease offline

El token JWT vive 5 minutos con refresh (`auth.config.ts:95-110`). Sin red, la sesión se cae a los 5 minutos: inaceptable en una caja.

**Lease de turno (licencia offline)** emitido por el backend al abrir caja:

```json
{
  "terminal_id": "...", "pharmacy_id": "...", "group_id": "...",
  "caja_id": "...", "sesion_caja_id": "...", "agent_id": "...",
  "serie_fiscal": "00-12345678", "issued_at": "...", "expires_at": "...",
  "max_offline_hours": 12, "min_app_version": "2.3.0",
  "allowed_offline_ops": ["venta", "cobro", "arqueo"],
  "signature": "ed25519:..."
}
```

- Firmado por el backend; verificado y guardado localmente. Válido hasta el cierre del turno o `max_offline_hours`.
- **Anti-manipulación de reloj**: se compara contra `server_time_seen` (último timestamp del server) y contra un contador monótono en la DB; adelantar el reloj no extiende el lease.
- **Permisos offline**: whitelist explícita en el lease, no los permisos completos del rol.
- **PIN local**: hash argon2 por agente cacheado, para acciones sensibles dentro del turno. Otro agente distinto no puede abrir turno offline.
- `min_app_version` permite cortar versiones viejas cuando cambie el contrato.

---

## 10. Fiscal (Venezuela): lo más delicado

Lo bueno: en modo `fiscal` **la máquina física posee el correlativo y el número de control**, y el backend solo persiste lo que el POS le manda (`pipeline.rs:364-397`). Eso significa que **facturar offline es viable sin inventar numeración**.

Cadena offline:

1. POS arma la venta y la imprime en la máquina fiscal vía `service_fiscal` (`127.0.0.1:8000`, loopback: funciona sin internet).
2. La máquina devuelve número de control + serie; se guardan en `order_local.fiscal_numero_control` / `fiscal_serie`.
3. La orden entra al outbox con esos datos: el backend los persiste tal cual.
4. Z del día: se imprime local, se guarda la lectura de la máquina en `fiscal_z_pending`.
5. Al reconectar: **primero las ventas, después la captura de máquina, después el registro del Z** (el libro de ventas se construye del Z: `z_reports_impl.rs:1755`). El orden no es negociable.

Riesgos y guardas:

- **Dos turnos/Z del mismo día sin subir**: el registro del Z debe ser idempotente por `(farmacia, fecha, número de Z)`.
- **Reemplazo de la máquina fiscal**: si cambia el serial, el libro por serie se rompe. Se detecta y se bloquea el turno offline hasta sincronizar.
- **Modo `SIMPLE`/`POS80` (sin máquina)**: el correlativo lo asigna el backend (`pipeline.rs:306-312`). Offline se usa una **reserva de bloque** emitida al abrir turno — ver §10.1.
- **IGTF**: se calcula en el backend (`compute_igtf_bs`, `pipeline.rs:368`) pero la máquina fiscal también lo calcula. Riesgo de diferencia de un céntimo al sincronizar: el comprobante físico manda, el backend acepta el monto impreso y registra la diferencia si la hay.

---

## 11. Caja y arqueo

- `cash_movement_local` acumula **todo** el turno: ventas, devoluciones, gastos, apertura y traspasos internos, con `metodo`, `moneda`, `monto_original`, `monto_ves` y `tasa`.
- El arqueo se puede **calcular** en cualquier momento offline; el `conteo_fisico` se registra local (mismos campos que `ConteoFisicoDto`: totales por método/moneda, `dto.rs:513`).
- El cierre (`POST /admin/sesiones/cierre`) exige red. Sin red: el turno entra en `CIERRE_PENDIENTE`, se prohíben ventas nuevas y la UI muestra el bloqueo con la ruta de salida (reintentar, exportar turno, llamar a soporte).
- El estado final `estado_cierre=Pendiente` + aprobación (`cierres.rs:111`) se respeta igual: la aprobación es online.
- **Invariante probada**: `diferencia = contado − esperado`, y `esperado` reconstruido localmente debe coincidir con el del backend cuando se sincroniza. Si no coincide, es un bug, no un caso de negocio.
- **Bloqueos del cierre** (en este orden): outbox con pendientes, ventas con stock negativo sin conteo del lote, Z pendiente de registro, reserva fiscal con huecos sin reportar.

### 10.1 Reserva de correlativos (decisión D4)

Para farmacias sin máquina fiscal, el backend entrega un rango al abrir turno:

```
POST /admin/sesiones/{id}/reserva-fiscal
→ { serie: "POS80", desde: 1001, hasta: 1050, expira_at: "...", firma: "..." }
```

Reglas:

- El rango se **persiste firmado** en `session_lease` y se consume localmente en orden estricto, sin saltos.
- Al reconectar se reportan **consumidos y no consumidos**. Los no consumidos se devuelven como `huecos` para que el libro de ventas los registre con motivo, no como un salto inexplicable.
- **Reposición** al reconectar o al agotarse el 80 % del bloque.
- Si el bloque se agota sin red: se bloquea la emisión fiscal y se sigue vendiendo en `nota de entrega` (con el aviso en el modal), nunca con numeración inventada.
- El rango es por **terminal y turno**, no por farmacia: dos cajas nunca comparten correlativos.
- Riesgo residual: bloques reservados y nunca usados (huecos). Se acota con bloques chicos (50) y reporte inmediato.

---

## 12. Actualización del ejecutable

Se replica el patrón de `restaurante` **con las cuatro correcciones**:

| Aspecto | Propuesta |
| --- | --- |
| Bundle | Tauri v2, `targets: ["nsis"]`, `installMode: "currentUser"`, `webviewInstallMode: downloadBootstrapper` |
| Firma | minisign (`createUpdaterArtifacts`) + Authenticode del instalador para evitar SmartScreen |
| Bucket | R2, prefijo `desktop/`: `updater.json` firmado, `latest.json`, `setup.exe`, `setup-<sha>.exe` |
| Endpoints | LAN primero (misma IP del backend de la farmacia), público después; `/api/desktop/updater` con rewrite a proxy LAN |
| Detección de plataforma | `"__TAURI_INTERNALS__" in window` (patrón de `os-detect.ts:33-36`) |
| UI | Modal con progreso **solo en desktop**; en web no se monta |
| Estado "sin conexión" | **Nunca** reportar "Al día" si el check falló: tres estados distintos (`actualizado` / `sin_conexion` / `error`) |
| Canales | `stable` y `beta`, por farmacia y por terminal (rollback selectivo) |
| Guarda de turno | No actualizar con turno abierto u outbox con pendientes; diferir a horario no pico |
| Salto de versión | Bloquear downgrade si `schema_version` de la DB es mayor que el de la app |
| Datos | La DB vive en `%APPDATA%`, fuera del bundle: sobrevive a updates y reinstalaciones |
| Migración de DB local | Backup automático antes de migrar + migraciones solo hacia adelante + verificación post-migración |

Release script: `scripts/release-desktop.sh` equivalente (bump en `tauri.conf.json` + `Cargo.toml`, firma, subida a R2, publicación de los dos manifiestos) corriendo en CI *y* local.

---

## 13. Seguridad

- **Cifrado en reposo**: la DB local contiene ventas, clientes y datos fiscales. SQLCipher (`better-sqlite3-multiple-ciphers`) con clave derivada de DPAPI del usuario; o, como mínimo, permisos de archivo + backup cifrado.
- **MQTT**: credenciales por terminal, ACL de solo lectura sobre su farmacia, revocables. Sin password global en el cliente.
- **Lease firmado**: nunca JWT sin verificar expiración ni lease sin firmar.
- **PIN**: argon2, nunca reversible; bloqueo por intentos.
- **Sin secretos en el bundle**: nada de `NEXTAUTH_SECRET` ni claves dentro del `.exe`; el sidecar recibe lo suyo por archivo de configuración protegido.
- **Auditoría**: cada operación local lleva `terminal_id`, `device_time` y `server_time`; el backend marca `origen=offline_sync` para que libro, kardex y arqueo sean auditables.

---

## 14. Riesgos

| # | Riesgo | Severidad | Mitigación |
| --- | --- | --- | --- |
| R1 | Dinero perdido si la PC muere antes de sincronizar | **Alta** | WAL+FULL, backup automático, export de emergencia, alerta bloqueante |
| R2 | Venta duplicada por reintento | **Alta** | Idempotencia real en el backend (`client_order_id` / `client_op_id`) |
| R3 | Turno descuadrado por stock divergente | **Alta** | Stock efectivo local, política de sobreventa explícita, ajuste auditado |
| R4 | Correlativo fiscal duplicado o Z faltante | **Alta** | La máquina es dueña del número; subida ordenada; Z idempotente |
| R5 | "Sincronizado" falso por confiar en el 200 del pipeline async | **Alta** | Fase de confirmación por estado real |
| R6 | Reloj manipulado para extender el lease | Media | `server_time_seen` + contador monótono |
| R7 | Update en medio del turno | Media | Guarda de outbox/turno, canales, rollback |
| R8 | Divergencia de contrato app/backend | Media | `min_app_version` en el lease, compatibilidad N-2 |
| R9 | Ramas por plataforma mal puestas (modal en web) | Media | Un único módulo `capabilities`, pruebas de plataforma |
| R10 | Migración de la DB local destruye datos | Media | Backup previo + migraciones hacia adelante + test de migración |
| R11 | Instalador enorme o sidecar inestable | Media | Spike de Fase 0 con criterio de salida medible |
| R12 | Venta fantasma: un cajero abusa del stock negativo offline | **Alta** | Stock efectivo local, confirmación explícita cuando es 0, tope por terminal que bloquea y pide supervisor, reporte por cajero, controlados siempre bloqueados |
| R13 | Huecos de correlativo por bloques reservados y no consumidos | **Alta** | Reporte de no consumidos al reconectar, bloques chicos, bloqueo de emisión al agotarse |

---

## 15. Plan de implementación por fases

| Fase | Entregable | Criterio de salida |
| --- | --- | --- |
| **F0** Spike técnico | Tauri + sidecar Next standalone en Windows, SQLite escribiendo, health check, updater de prueba | `.exe` que abre la caja desde `127.0.0.1` y persiste una venta en SQLite; tamaño y tiempo de arranque medidos |
| **F1** Capa de plataforma | `platform.ts` + `capabilities` + selector de transporte; web intacta | Suite web verde, sin cambios de comportamiento en producción |
| **F2** Persistencia local | Esquema SQLite, migraciones, repositorios, backup | Tests de migración y de atomicidad de una venta |
| **F3** Caché de inventario | Snapshot al abrir, TTL, stock efectivo, refresco | Test: vender 3 offline deja el stock local correcto y el server reconcilia |
| **F4** Outbox + idempotencia | Interceptor en el proxy, outbox, `client_order_id` en backend, endpoint de estado | Test de doble envío → una sola venta |
| **F5** Venta offline | Venta + cobro offline, modal "guardado local", bandeja de pendientes, impresión local | E2E con red cortada (Playwright `setOffline(true)`) durante la venta |
| **F6** Caja, arqueo y fiscal | `cash_movement_local`, arqueo local, cierre pendiente, Z pendiente, reserva de correlativos (§10.1) y bandeja de inventario con conteo obligatorio (§6.3) | Invariante del arqueo probada; cierre bloqueado sin conteo de lotes negativos |
| **F7** MQTT + reconciliación | Deltas de inventario, ACL por terminal, conflictos | Broker caído no afecta la caja |
| **F8** Lease y seguridad | Lease firmado, PIN, permisos offline, cifrado | Test de reloj adelantado no extiende el lease |
| **F9** Release | Script de release, R2, canales, guardas de update, migración con backup | Update de v1 a v2 sin perder un turno pendiente |
| **F10** Piloto | Una farmacia con turnos reales y rollback listo | Un turno completo offline cerrado y cuadrado contra el backend |

Verificación transversal: tests de contrato del replay (payload idéntico al que acepta el backend hoy), test de caos (matar la red a mitad de venta), test de reloj, y un simulador de turno offline reproducible.

---

## 16. Decisiones abiertas

| ID | Decisión | Opciones | Recomendación |
| --- | --- | --- | --- |
### 16.1 Decididas

| ID | Decisión | Resuelto |
| --- | --- | --- |
| **D1** | Empaquetado desktop | **Sidecar Next standalone dentro de Tauri** (ver §4) |
| **D2** | Base local | **SQLite en WAL, escrito solo por el sidecar** (ver §5) |
| **D3** | Sobreventa al sincronizar | **Aceptar la venta con stock negativo auditado** y bandeja de inventario — ver §6.3 |
| **D4** | Fiscalidad offline sin máquina fiscal (`SIMPLE`/`POS80`) | **Reservar un bloque de correlativos al abrir turno** (ver §10.1) |

### 16.2 Abiertas

| ID | Decisión | Opciones | Recomendación |
| --- | --- | --- | --- |
| D5 | Cifrado de la DB local | SQLCipher · solo permisos | SQLCipher |
| D6 | Venta a crédito offline | Prohibida · permitida con bandera | Prohibida |
| D7 | TTL del inventario | Hasta cierre de turno · 8 h · 12 h | Hasta cierre de turno + refresh cada 5 min |
| D8 | Tamaño del bloque fiscal reservado | 20 · 50 · por hora estimada | 50, con reposición al reconectar |

---

## Log

- L1 (solicitud original, literal): análisis del patrón Tauri/updater/bucket del proyecto `restaurante` y planificación de una versión offline y web con el mismo código, con órdenes e inventario locales, sincronización de inventario vía MQTT, apertura/cierre de caja con internet y arqueo íntegro del turno.
- L2: se agrega a la planificación la comparativa y elección de la base de datos local (JSON, SQLite, SurrealDB).
- L3: decisiones tomadas — D1 sidecar Next standalone dentro de Tauri; D2 SQLite en WAL escrito solo por el sidecar; D3 **rechazar la venta sin stock y mandarla a bandeja** (se agrega §6.3 con el flujo obligatorio y el bloqueo del cierre); D4 **reservar bloque de correlativos al abrir turno** (se agrega §10.1 con manejo de huecos).
- L4: D3 revisada. Se plantea que rechazar una venta ya cobrada rompe caja, libro de ventas y arqueo a la vez (el Z de la máquina fiscal ya la cuenta y no hay nota de crédito posible sin venta de origen), y que el stock del sistema desactualizado no implica que el producto no existiera. **D3 final: aceptar la venta con stock negativo auditado**, con guardas contra la venta fantasma (stock efectivo local, tope por terminal, reporte por cajero, controlados bloqueados antes de cobrar) y conteo físico obligatorio del lote antes del cierre. El rechazo queda solo para conflictos de catálogo y de estado de sesión.
