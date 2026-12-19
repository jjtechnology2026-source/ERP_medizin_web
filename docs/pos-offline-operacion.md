# Operación del POS offline: qué hace, qué no y qué hacer si pasa

Guía de soporte para la caja con el ejecutable de escritorio. Cubre los casos
borde de `odd/tasks/pos-offline-desktop.md`. Va ordenada por lo que hay que
hacer, no por lo que pasó.

## 1. Lo que el modo offline permite y lo que no

| Se puede sin internet | Requiere internet |
| --- | --- |
| Vender y cobrar (mixto, multimoneda) | Iniciar sesión (login del agente) |
| Consultar catálogo y stock efectivo | Abrir turno de caja (emite el lease) |
| Imprimir ticket y reporte Z | Cerrar turno de caja |
| Registrar arqueo y conteo físico | Aprobar cierre / apertura (supervisor) |
| Anotar pendientes y conflictos | Traspaso de efectivo entre cajas |
| Actualizar el inventario local por MQTT | Nota de crédito / anulación |
| | Venta a crédito |
| | Actualizar el ejecutable |
| | Primer arranque de la terminal (una sola vez) |

Sin internet, una venta se guarda local y el aviso dice:
*"La orden se guardó local. Se sincroniza cuando vuelva el internet."*

El **primer arranque** de una terminal necesita internet: sin eso no hay agente
ni catálogo, y la pantalla queda bloqueante hasta que haya red. Después de ese
primer arranque, la terminal abre y opera sin red mientras el turno siga abierto
y el permiso vigente.

## 2. Qué ve el cajero

- **Chip de estado** en la barra: en línea / sin conexión / sincronizando, con el
  contador de pendientes.
- **Aviso pequeño arriba** cada vez que una venta queda local.
- **Cartel "esto necesita internet"** cuando intenta una operación de la columna
  derecha de la tabla: dice la operación y qué hacer.
- **Bandeja de pendientes**: las ventas sin subir, los incidentes de stock y los
  conflictos, con la hora y el monto.
- **Salidas legales de cada venta en conflicto**: *Completar*, *Sustituir
  producto* y *Anular con devolución*, cada una con su condición y el motivo
  cuando no está disponible.
- **Pedido de PIN del agente** cuando la acción lo exige: resolver un conflicto
  de la bandeja, levantar el tope de ventas en negativo o autorizar un descuento
  sobre el límite. Es el PIN propio del agente (la misma contraseña del agente;
  no hay una credencial separada de supervisor) y sigue valiendo aunque la
  sesión se haya cerrado por sí sola.
- **Cartel de cierre bloqueado**: dice el motivo exacto (sin red, pendientes,
  conflictos) y la lista de lo que falta.
- **Aviso sanitario de lote vencido**: al cobrar un lote cuya fecha de
  vencimiento ya pasó según la fecha local del equipo, la venta **no se bloquea**:
  se cobra con el aviso y queda marcada como incidente sanitario en la orden.

## 3. Incidentes: qué hacer

### Códigos de rechazo que ve el cajero

Cuando la terminal rechaza una operación, el mensaje trae un **código** además
del texto. El código es el que sirve para diagnosticar.

| Código | Qué significa | Qué hacer |
| --- | --- | --- |
| `LOCAL_DB_READ_ONLY` | Falló la verificación de integridad de `pos.db` al arrancar: la terminal quedó en solo lectura. Se puede consultar y exportar, no cobrar. | No cobrar. Copiar la carpeta de datos y restaurar el respaldo más reciente; llamar a soporte. |
| `LOCAL_DB_UNREADABLE` | No se pudo abrir `pos.db`: el archivo está dañado o no es una base SQLite válida. | Restaurar el respaldo más reciente. Sin base local no se cobra. |
| `DB_BACKUP_FAILED` | No se pudo escribir o verificar el respaldo previo a la migración. La terminal no migra. | Liberar espacio en la carpeta de datos y reintentar; si reincide, reinstalar la versión. |
| `DB_MIGRATION_FAILED` | La migración de la base local falló (si había respaldo verificado, se restauró). | No migrar a la fuerza: reinstalar la versión anterior o llamar a soporte. |
| `SCHEMA_DOWNGRADE` | La base local es de una versión más nueva que la aplicación instalada. | No migrar ni forzar: reinstalar la versión más nueva del ejecutable. |
| `DISK_FULL` | No hay espacio suficiente en la carpeta de la base (menos de 20 MiB libres, o SQLite devolvió `SQLITE_FULL`). No se guardó nada: **la venta sigue en pantalla**. | Liberar espacio y reintentar. Nunca borrar `pos.db` ni sus archivos `-wal`/`-shm`. |
| `SALE_INTENT_PENDING` | Hay un comprobante impreso sin venta registrada (corte entre imprimir y guardar): la terminal bloquea hasta reconciliarlo. | No cobrar de nuevo. Enlazar el comprobante a la venta guardada que ya lleva ese id, o descartarlo con un motivo (queda auditado). |
| `CIERRE_PENDIENTE` | El envío del cierre no confirmó en el backend: el turno quedó pendiente de cierre. | No se vende más: la terminal sincroniza y reintenta el cierre sola. Esperar a que el contador quede en 0 y volver a cerrar. |
| `CLOCK_TAMPERED` | El reloj del equipo fue hacia atrás (hora inválida): el turno queda bloqueado para operar sin internet. | Abrir un turno nuevo **con internet** en esta terminal para restablecer el reloj. |
| `LEASE_TERMINAL_MISMATCH` | El permiso del turno pertenece a otra terminal, o la base se copió a otra máquina. | Abrir un turno nuevo con internet en esta terminal. |
| `LEASE_PHARMACY_MISMATCH` | El permiso del turno pertenece a otra farmacia. | Abrir un turno nuevo con internet en esta farmacia. |
| `LEASE_INVALID` | La firma del permiso no verifica en esta terminal. | Abrir un turno nuevo con internet; si reincide, llamar a soporte (ancla de confianza / clave pública del lease). |
| `APP_UPDATE_REQUIRED` | La versión instalada es anterior al `min_app_version` que exige el backend. | Actualizar la app antes de operar. |
| `DISCOUNT_LIMIT_EXCEEDED` | Descuento por encima del 10 % del subtotal sin descuento, sin el PIN del agente. | Pedir el PIN del agente (su propia contraseña), o dejar el descuento dentro del límite. |
| `CREDIT_NEEDS_INTERNET` | Venta a crédito sin red: el límite de crédito no se puede verificar. | Cobrar con otro medio o esperar la conexión. |
| `TRASPASO_NOT_ALLOWED_OFFLINE` | Traspaso de efectivo entre cajas sin red. | Hacerlo con internet. |
| `CONTROLLED_WITHOUT_STOCK` | Producto controlado con stock efectivo 0: su libro no admite inventario negativo. | Verificar existencia física y corregir el stock antes de vender. |
| `STOCK_ZERO_CONFIRMATION_REQUIRED` | El producto no tiene stock efectivo disponible en el lote: exige confirmación explícita de venta sin stock. | Confirmar la venta desde el aviso; si no se confirma, no se cobra. |
| `NEGATIVE_STOCK_LIMIT` | Se alcanzó el tope de ventas con stock negativo del turno (3 ventas o 15 %). | Pedir el PIN del agente; antes de seguir vendiendo, cuadrar el conteo. |

### Primer arranque de la terminal sin internet
La terminal **no abre caja** sin internet la primera vez: hace falta para bajar el
agente, el catálogo y el permiso del turno. La pantalla de arranque lo dice y
bloquea hasta que haya red.
**Hacer**: conectar la terminal a la red, abrir turno normalmente y recién
después trabajar sin conexión.

### Se fue la luz o se cerró la aplicación
**No hay nada que reparar.** Al abrir, la terminal rearma lo que quedó a medio
enviar y continúa el turno donde estaba. La base local escribe con recuperación
(`WAL` + `synchronous=FULL`): una venta está completa o no está.

**Hacer**: abrir la app. Si al abrir aparece *solo lectura*, ver "base local
corrupta".

### Corté sin internet y abrí de nuevo (sigue sin internet)
El turno y las ventas están ahí. Se puede seguir vendiendo mientras el permiso
del turno siga vigente. Si el permiso venció, la terminal bloquea ventas y queda
en solo lectura para consultar y exportar: **hace falta internet para reactivar**.

### "Esta operación necesita internet"
Es la operación de la columna derecha de la tabla (§1). No hay forma de hacerla
offline a propósito. Si es el cierre de caja y hay prisa, la ruta es restaurar la
conexión; el turno no admite ventas nuevas mientras está pendiente de cierre.

### El turno quedó pendiente de cierre (`CIERRE_PENDIENTE`)
El cierre se pidió y el backend no confirmó (red o backend caído). El turno **no
vuelve a vender**: queda pendiente de cierre y el cierre encolado se reintenta
solo.
**Hacer**: no abrir ventas nuevas. Al volver la red, la terminal sincroniza y
reintenta el cierre; cuando el contador de pendientes queda en 0, el turno se
puede cerrar.

### El cierre queda bloqueado y muestra la lista
El cierre no se hace con pendientes: el cartel dice el motivo y la **lista** de
lo que falta (ventas sin subir, conflictos abiertos, Z sin registrar, lotes
negativos sin contar).
**Hacer**: resolver lo que muestra la lista en orden; el cierre se habilita solo
cuando la lista queda vacía.

### Anulé una venta con nota de crédito y el cierre seguía trabado
La anulación con devolución emite la nota de crédito y encola la devolución: la
venta anulada **deja de trabar el cierre**. Si el cierre sigue bloqueado, el
motivo es otro de la lista.
**Hacer**: mirar la lista del cartel; la venta anulada ya no está entre los
pendientes.

### Venta con lote vencido al cobrar
La venta **no se bloquea** (la dispensación ya ocurrió y ocultarla es peor): se
cobra con un aviso sanitario explícito, la orden queda marcada como incidente
sanitario y el incidente se reporta al sincronizar. La fecha se compara contra el
reloj local del equipo.
**Hacer**: avisar al responsable sanitario de la farmacia; separar el lote del
anaquel. El aviso es en pantalla del cajero; el listado en la bandeja todavía no
muestra el incidente (ver deuda E6 en `docs/handoff-pos-offline.md`).

### Venta con stock insuficiente al reconectar
La venta **se aplica igual** y el lote queda en negativo, marcado
`origen=offline_sync`. Aparece en la bandeja como incidente.
**Hacer**: antes de cerrar el turno hay que **contar el lote físicamente** y
cuadrar el kardex. El negativo no es un error de la terminal: es el sistema
diciendo que el registro de stock estaba desactualizado.

### Demasiadas ventas en negativo en el mismo turno
Al superar 3 ventas con negativo o el 15 % del turno, la terminal **bloquea más
ventas offline** y pide el PIN del agente. Es la guarda anti venta fantasma.
**Hacer**: revisar la bandeja; si hay que seguir vendiendo, primero cuadrar el
conteo y autorizar con el PIN del agente.

### La bandeja me pide el PIN del agente
Es el PIN propio del agente que abrió el turno (la misma contraseña del agente;
no hay un PIN separado de supervisor), validado **sin internet** contra el
verificador que vino firmado en el permiso del turno y quedó cacheado en la
terminal. Se pide para resolver un conflicto de la bandeja, levantar el tope de
ventas en negativo y autorizar un descuento sobre el límite.

- 3 intentos fallidos seguidos **bloquean el PIN 5 minutos**. El bloqueo se
guarda en la base local, así que sobrevive a cerrar y abrir la aplicación;
durante el bloqueo ni el PIN correcto pasa (el aviso dice cuántos minutos
faltan).
- **Cada intento queda auditado** (correcto, incorrecto y bloqueado).
- Si el agente no tiene verificador en el permiso del turno, la acción queda
**bloqueada** con aviso explícito: nunca se autoriza en silencio.
- El verificador pertenece al agente y a la terminal, no a la vida del turno: si
**la sesión se cierra por sí sola**, el mismo agente puede seguir autorizando
estas acciones con su PIN.

**Hacer**: esperar los minutos del aviso y reintentar con el PIN del mismo agente.
No es una falla de red: el PIN se valida local.

### Quiero sacar una venta en conflicto de la bandeja
Hay tres salidas legales, cada una con su condición:

- **Completar**: reintenta el envío de la misma orden al servidor (idempotente
por la clave de la orden: no crea una venta nueva). Solo con red.
- **Sustituir producto**: cambia un producto y su lote por otro del catálogo
local, recalcula el total y reenvía. **Solo sin comprobante fiscal**; con
comprobante emitido la única salida legal es anular.
- **Anular con devolución**: emite la nota de crédito en el backend y encola la
devolución como solicitud. **Solo con comprobante fiscal**. No toca la caja ni
el stock local: los números los corrige la devolución en el sistema.

Sin red las tres quedan deshabilitadas y la bandeja muestra el cartel
*"necesita internet"*. Las tres piden el PIN del agente. Una venta que todavía
se está sincronizando no admite ninguna de las tres.

### Producto escaneado que no está en el catálogo local
No se agrega a ciegas: la venta se corta y pide buscar el producto. Es a
propósito (si el catálogo no lo conoce, no hay a quién atribuir el stock).
**Hacer**: buscar por nombre; si no existe, cambiar a conexión y refrescar
catálogo antes de cobrar.

### Producto controlado con stock 0
**Bloqueado antes de cobrar**, con o sin internet. El libro de controlados no
admite inventario negativo.
**Hacer**: verificar existencia física; si hay, corregir el stock desde el panel
antes de vender.

### Un cliente nuevo no aparece después de sincronizar
Se subió y el backend lo rechazó (documento duplicado, por ejemplo). Queda en la
bandeja como conflicto.
**Hacer**: resolver a mano en la bandeja; no volver a crearlo.

### El ticket salió pero la venta no aparece
Puede ser el corte entre imprimir y guardar (caso B2). Al arrancar, la terminal
lo detecta y bloquea hasta reconciliar.
**Hacer**: no cobrar de nuevo. Buscar la venta en la bandeja; si no está, usar
el ticket físico para reconstruirla y avisar a soporte con el número de control
fiscal impreso.

### El Z se imprimió y no se registró
Queda en `fiscal_z_pending` y **bloquea el cierre** hasta subirlo.
**Hacer**: al volver la conexión, la terminal lo sube sola antes del cierre. Si
se perdió el papel, **recapturar la lectura desde la máquina fiscal** con el
motivo de la recaptura: sin lectura de la máquina y sin motivo no se recaptura
nada, y la recaptura queda auditada (quién y por qué).

### Disco lleno (`DISK_FULL`)
La terminal **bloquea ventas nuevas con aviso** antes de cobrar: el chequeo mira
el espacio libre de la carpeta de la base antes de cobrar. Si aun así SQLite se
queda sin espacio, el rechazo es el mismo código y **la venta en curso sigue en
pantalla** (no se perdió nada).
**Hacer**: liberar espacio y reintentar. Nunca borrar `pos.db` ni sus archivos
`-wal`/`-shm`.

### Base local corrupta (`LOCAL_DB_READ_ONLY` / `LOCAL_DB_UNREADABLE`)
Al arrancar la comprobación de integridad falla o el archivo no abre: la terminal
entra en **solo lectura** (`LOCAL_DB_READ_ONLY`) o no puede cobrar
(`LOCAL_DB_UNREADABLE`) y no permite vender.
**Hacer**: no reintentar ventas. Copiar la carpeta de datos y restaurar el último
backup (`backupBeforeMigrate` guarda copias antes de migrar). Un turno con
pendientes se puede exportar y subir desde otra máquina.

### La base no migró (`DB_BACKUP_FAILED` / `DB_MIGRATION_FAILED`)
Antes de migrar, la terminal escribe un respaldo y lo **verifica**; si el respaldo
falla, no migra (`DB_BACKUP_FAILED`). Si la migración falla y había respaldo
verificado, se restaura y el rechazo es `DB_MIGRATION_FAILED`.
**Hacer**: liberar espacio en la carpeta de datos y reintentar; si no migra,
reinstalar la versión anterior o llamar a soporte. Nunca borrar el respaldo.

### La app quedó vieja (`SCHEMA_DOWNGRADE` / `APP_UPDATE_REQUIRED`)
`SCHEMA_DOWNGRADE`: la base local es de una versión más nueva que la app
instalada (por ejemplo, se instaló una versión vieja encima).
`APP_UPDATE_REQUIRED`: el backend exige una versión mínima (`min_app_version` del
permiso del turno) y esta terminal no llega.
**Hacer**: no forzar la migración. Reinstalar la versión más nueva del ejecutable
y volver a abrir turno con internet.

### Se va la red justo después de enviar una venta
El reintento es idempotente por la clave de la orden: no se duplica.
**Hacer**: nada. El contador baja solo.

### El backend responde 500 / 503 (hay red pero está caído)
Se trata como degradado, no como offline puro: la venta se encola igual.
**Hacer**: nada del lado de la caja; reportar el 5xx al equipo de backend.

### La actualización disponible a mitad del turno
**No se instala con turno abierto ni con pendientes.** El updater difiere la
instalación con el motivo explícito (turno abierto o cola con pendientes) y no
descarga nada. Se aplica al cerrar el turno o en horario sin ventas.
**Hacer**: cerrar turno, esperar a que la cola quede en cero, actualizar.

### El buscador de actualización dice "sin conexión"
Es un estado distinto de "al día": la terminal no pudo consultar el servidor de
actualizaciones. No significa que no haya versión nueva.
**Hacer**: revisar la red; reintentar la búsqueda manual.

## 4. Rutina del turno

**Apertura (con internet, obligatoria)**
1. Iniciar sesión. Si no hay red, no se puede abrir turno ni, en el primer
   arranque, abrir la terminal.
2. Abrir caja: se emite el permiso offline del turno y se **congela la tasa de
   cambio** del turno (la tasa no cambia aunque cambie en el sistema con el turno
   abierto).
3. La terminal descarga el catálogo al abrir turno y lo refresca en el turno
   (vence a los 5 minutos) y después de cada venta. Los cambios de precio o stock
   del catálogo que llegan en el refresco quedan auditados.
4. Confirmar que el catálogo quedó descargado (el chip debe decir "en línea" y
   el contador de pendientes en 0).

**Durante el turno**
1. Si se cae la red, seguir vendiendo normal.
2. Mirar el contador de pendientes de vez en cuando.
3. No cerrar la sesión del agente ni cambiar de cajero sin red.
4. El arqueo se puede registrar sin red: se encola y se sube tal cual. El Z
   capturado sin red también entra a la cola.
5. Un descuento por encima del 10 % pide el PIN del agente; los controlados con
   stock 0, la venta a crédito y el traspaso entre cajas quedan bloqueados sin
   red.

**Cierre (con internet, obligatorio)**
1. Vaciar la bandeja: ningún conflicto abierto.
2. Contar los lotes que quedaron en negativo.
3. Cerrar el turno. Si el cartel lo bloquea, dice el motivo y la lista exacta de
   lo que falta.
4. Confirmar que el contador de pendientes quedó en 0.

Si el cierre no confirma en el backend, el turno queda en `CIERRE_PENDIENTE`: no
se vende más, el cierre se encola y se reintenta solo. Una venta anulada con nota
de crédito deja de trabar el cierre.

## 5. Dónde viven los datos

- Base local: carpeta de datos de la app en el equipo del POS
  (`%APPDATA%\com.mara.pos\pos.db` en Windows), fuera del instalador: sobrevive a
  actualizaciones y reinstalaciones.
- Copias: `pos.db` + `pos.db-wal` + `pos.db-shm` se copian juntos; nunca
  separados.
- La base se puede llevar a otra máquina, pero el permiso del turno está firmado
  y atado a terminal, farmacia y caja: no habilita ventas en otra caja.
- Credenciales del broker MQTT: `MQTT_URL`, `MQTT_USERNAME` y `MQTT_PASSWORD`
  viven en el entorno del sidecar en la máquina del POS. Si faltan o el broker
  está caído, la caja opera igual: el refresco de inventario sigue por HTTP.
- Ancla de confianza del permiso (clave pública del lease): sale de
  `MARA_POS_LEASE_PUBKEY` en el entorno del sidecar, o del archivo
  `lease-pubkey.txt` en la misma carpeta que `pos.db`. Tiene que quedar **fuera**
  de la base: si no hay ancla externa y solo queda la copia dentro de la base, la
  terminal queda en estado **degradado** (se ve en el estado local para soporte).
  El lanzador de escritorio exporta la variable y escribe el archivo.
- Identificador de terminal: `MARA_POS_TERMINAL_ID` en el entorno del sidecar; si
  no está, se usa el nombre del equipo. El permiso del turno queda atado a esa
  terminal.
- Versión de la app: `MARA_POS_APP_VERSION` (el `productVersion` del build); con
  ella el backend aplica `min_app_version` y la terminal deja de operar con
  `APP_UPDATE_REQUIRED` si quedó vieja.
- El estado del updater distingue "sin conexión" (no se pudo consultar el
  servidor) de "al día": **nunca** mostrar "al día" cuando no hubo respuesta.

## 6. Qué no probar nunca en producción

- Borrar o editar `pos.db` a mano.
- Cambiar el reloj del equipo para "estirar" el turno offline: el permiso usa la
  última hora vista del servidor como piso.
- Reproducir una versión ya publicada del ejecutable (rompe las firmas de quien
  ya la bajó).
- Instalar una versión más vieja sobre una base más nueva: la terminal la
  rechaza por versión de esquema.
