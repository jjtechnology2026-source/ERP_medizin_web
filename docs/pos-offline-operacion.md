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

Sin internet, una venta se guarda local y el aviso dice:
*"La orden se guardó local. Se sincroniza cuando vuelva el internet."*

## 2. Qué ve el cajero

- **Chip de estado** en la barra: en línea / sin conexión / sincronizando, con el
  contador de pendientes.
- **Aviso pequeño arriba** cada vez que una venta queda local.
- **Cartel "esto necesita internet"** cuando intenta una operación de la columna
  derecha de la tabla: dice la operación y qué hacer.
- **Bandeja de pendientes**: las ventas sin subir, los incidentes de stock y los
  conflictos, con la hora y el monto.
- **Cartel de cierre bloqueado**: dice el motivo exacto (sin red, pendientes,
  conflictos) y la salida.

## 3. Incidentes: qué hacer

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

### Venta con stock insuficiente al reconectar
La venta **se aplica igual** y el lote queda en negativo, marcado
`origen=offline_sync`. Aparece en la bandeja como incidente.
**Hacer**: antes de cerrar el turno hay que **contar el lote físicamente** y
cuadrar el kardex. El negativo no es un error de la terminal: es el sistema
diciendo que el registro de stock estaba desactualizado.

### Demasiadas ventas en negativo en el mismo turno
Al superar 3 ventas con negativo o el 15 % del turno, la terminal **bloquea más
ventas offline** y pide supervisor. Es la guarda anti venta fantasma.
**Hacer**: supervisor revisa la bandeja; si hay que seguir vendiendo, primero
cuadrar el conteo.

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
se perdió el papel, recapturar la lectura desde la máquina fiscal.

### Disco lleno
La terminal **bloquea ventas nuevas con aviso** antes de cobrar.
**Hacer**: liberar espacio y reintentar. Nunca borrar `pos.db` ni sus archivos
`-wal`/`-shm`.

### Base local corrupta
Al arrancar la comprobación de integridad falla: la terminal entra en **solo
lectura** y no permite vender.
**Hacer**: no reintentar ventas. Copiar la carpeta de datos y restaurar el último
backup (`backupBeforeMigrate` guarda copias antes de migrar). Un turno con
pendientes se puede exportar y subir desde otra máquina.

### Se va la red justo después de enviar una venta
El reintento es idempotente por la clave de la orden: no se duplica.
**Hacer**: nada. El contador baja solo.

### El backend responde 500 / 503 (hay red pero está caído)
Se trata como degradado, no como offline puro: la venta se encola igual.
**Hacer**: nada del lado de la caja; reportar el 5xx al equipo de backend.

### La actualización disponible a mitad del turno
**No se instala con turno abierto ni con pendientes.** Se aplica al cerrar el
turno o en horario sin ventas.
**Hacer**: cerrar turno, esperar a que la cola quede en cero, actualizar.

### El buscador de actualización dice "sin conexión"
Es un estado distinto de "al día": la terminal no pudo consultar el servidor de
actualizaciones. No significa que no haya versión nueva.
**Hacer**: revisar la red; reintentar la búsqueda manual.

## 4. Rutina del turno

**Apertura (con internet)**
1. Iniciar sesión. Si no hay red, no se puede abrir turno.
2. Abrir caja: se emite el permiso offline del turno.
3. Confirmar que el catálogo quedó descargado (el chip debe decir "en línea" y
   el contador de pendientes en 0).

**Durante el turno**
1. Si se cae la red, seguir vendiendo normal.
2. Mirar el contador de pendientes de vez en cuando.
3. No cerrar la sesión del agente ni cambiar de cajero sin red.

**Cierre (con internet, obligatorio)**
1. Vaciar la bandeja: ningún conflicto abierto.
2. Contar los lotes que quedaron en negativo.
3. Cerrar el turno. Si el cartel lo bloquea, dice exactamente qué falta.
4. Confirmar que el contador de pendientes quedó en 0.

## 5. Dónde viven los datos

- Base local: carpeta de datos de la app en el equipo del POS
  (`%APPDATA%\com.mara.pos\pos.db` en Windows), fuera del instalador: sobrevive a
  actualizaciones y reinstalaciones.
- Copias: `pos.db` + `pos.db-wal` + `pos.db-shm` se copian juntos; nunca
  separados.
- La base se puede llevar a otra máquina, pero el permiso del turno está firmado
  y atado a terminal, farmacia y caja: no habilita ventas en otra caja.

## 6. Qué no probar nunca en producción

- Borrar o editar `pos.db` a mano.
- Cambiar el reloj del equipo para "estirar" el turno offline: el permiso usa la
  última hora vista del servidor como piso.
- Reproducir una versión ya publicada del ejecutable (rompe las firmas de quien
  ya la bajó).
- Instalar una versión más vieja sobre una base más nueva: la terminal la
  rechaza por versión de esquema.
