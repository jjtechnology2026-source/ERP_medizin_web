# Reporte Z y libro de ventas por modo de facturación

Hoy el cierre obliga a imprimir en los cuatro modos y no registra el Z si la
impresión falla. Los cuatro modos tienen que generar libro de ventas; sólo cambia
la fuente (máquina fiscal o datos del sistema) y si hay papel.

Repos: `ERP_medizin_web` (POS) y `Backend-administrativo` (Z y libro).
Ramas de despliegue de partida: `master` y `dev`.

## Specs

S1. En modo `simple` el cierre **no imprime nada** y no toca la máquina fiscal ni la
POS-58. No hay papel, no hay selector de dispositivo USB, no hay error de impresora.

S2. En modo `simple` el cierre muestra el modal de éxito y **queda registrado en el
backend** con su libro de ventas. El mensaje es de éxito, no de error.

S3. **Todos los modos generan libro de ventas.** Ningún modo sale sin libro.

S4. En modo `pos80` (POS-58) el cierre **se imprime**, obligatorio. Sin papel no hay
cierre.

S5. En modo `pos80` el libro de ventas se arma con la **data del backend**, no con
la lectura de la máquina.

S6. En modo `fiscal` (máquina fiscal) todo sigue como hoy: se lee/imprime por la
máquina y el libro sale de la lectura de la máquina.

S7. En modo `digital` el libro se arma con la **información de la base de datos**,
igual que `simple`, sin endpoint propio de Z.

S8. El libro del cierre tiene que mostrarle al operador **cuánto se vendió en el
día** y **si hubo anulaciones**, para que pueda leer el cierre aunque no haya
comprobante fiscal.

S9. Un modo que no imprime **no puede terminar en un error de impresora**.

S10. Las reglas de S1–S9 no cambian lo que ya funciona: el modo `fiscal` conserva su
aviso de «sin lectura de la máquina», y el libro sigue escribiéndose con la misma
forma de fila (base, IVA, IGTF, retención, exento, notas de crédito).

S11. El libro de un cierre que falló se rearma **solo, en el servidor, sin que el cajero
lo pida** y sin mostrarle un error mientras queden intentos. Agotados los intentos
(tres), el cierre queda `Pendiente`.

S11b. **El control vive en el administrador de farmacias**, no en la caja: la contadora
ve ahí los cierres con libro pendiente y tiene un botón para forzar el recálculo.
Mientras el reintento automático tenga intentos, el cajero no ve ningún error: registra
el cierre y sigue.

S11c. El reintento automático aplica cuando la configuración **no es máquina fiscal**.
En `maquina_fiscal` el libro sale de la lectura de la máquina, y rearmarlo con los
documentos del día produciría otro libro: ese camino conserva su reparación actual, que
ya funciona.

S12. Un cierre **sin comprobante fiscal** (`simple`, `pos80`, `digital`) también se puede
rearmar, y su libro es **el intervalo entre cierres**: desde el cierre anterior hasta él
mismo. Los mojones son los instantes de los cierres, **incluidos los que fallaron** —la
fila del Z se guarda con su `created_at` antes de escribir el libro, así que el instante
se conoce igual—. Nunca «el día», nunca «ahora», nunca el cierre siguiente, y nunca la
comparación por número de documento (que ordena `SIMPLE-2` después de `SIMPLE-10`).
El conjunto se **corrobora**: si los documentos del intervalo no coinciden con la
cantidad que declara el cierre, se niega con el motivo y no escribe nada.

S14. Las **notas de crédito** son filas del libro con el monto en negativo, y se escriben
igual en el alta y en el rearme. El monto de las anuladas del día queda informado en el
cierre para poder netearlo contra el totalizado.

S13. El historial del Z muestra lo que se vendió en el día —fiscal más lo que quedó sin
comprobante fiscal—, no sólo el bloque fiscal.

## Tasks

| ID | Specs | Repo | Qué | Ruta | Commit |
| --- | --- | --- | --- | --- | --- |
| T1 | S1,S4,S6,S7,S9 | ERP | Regla pura `cierrePorModo(modo)` en `lib/` + tests `.test.mjs` | inline | `fix/z-libro-por-modo-facturacion` |
| T2 | S1,S2,S4,S9 | ERP | `ZReportDialog`: `simple`/`digital` registran sin imprimir; `pos80` y `fiscal` imprimen | inline | `fix/z-libro-por-modo-facturacion` |
| T3 | S8 | ERP | Modal de resultado: total del día real (fiscal + sin comprobante) y anulaciones | inline | `fix/z-libro-por-modo-facturacion` |
| T4 | S3,S5,S7 | Backend | `exige_libro_del_cierre` exige libro también cuando hubo ventas sin comprobante fiscal | inline | `fix/z-libro-por-modo-facturacion` |
| T5 | S3,S5,S7 | Backend | Test de base: un Z `origen = libro` con facturas `SIMPLE-` deja `libro_estado = Completo` | inline | `fix/z-libro-por-modo-facturacion` |
| T6 | todas | — | Suites de ambos repos + verifier independiente | — | — |
| T7 | S12 | Backend | La reconstrucción del libro arma un cierre sin comprobante fiscal (sin rango fiscal) | inline | (unidad 3) |
| T8 | S11 | Backend | Reintento automático y silencioso con tope de 3 intentos sobre los cierres `Pendiente` | inline | (unidad 4) |
| T9 | S13 | Backend | El listado publica `non_fiscal_sales` con sus anulaciones | inline | (unidad 4) |
| T12 | S11b | Panel | Los cierres con libro pendiente, con botón para forzar el recálculo | inline | (unidad 5) |
| T11 | S13 | ERP | El historial del Z usa el total del día | inline | (unidad 5) |

## Log

L1 (pedido original, verbatim):

> Necesito que te muevas a las ramas principales de los despliegues. Y que pasa, hay un problema en el RP. ¿Qué pasa en los casos? Por ejemplo, cuando usamos un reporte Z y eres simple, lo que te tiene que, no tienes que imprimir ni nada. Una post 58, la máquina fiscal, por ejemplo. Lo que tiene es que decir, fue exitosamente reporte Z y que se registre en el back. Y en el backend. Se registren todos esos movimientos como ese libro de ese reporte Z, pues el libro de venta, ¿sabes? Pero lo que no quiero es que suceda cuando le doy reporte Z me dice error. USB post 58. No, no. Ese no, lo que tienes que tener un modal que te habla que fue exitosamente el reporte Z y se registra la información. En el caso del post 58 sí se imprime por el post 58. En el caso de la máquina fiscal, se imprime por la máquina fiscal, como ya viene configurado. En el factor el de facturación digital se utilizará en facturación digital y si se dice si fue exitoso. Voy a entender. Quiero que hagas pull primero para ver si hay cambios pendientes. Y después, si verificas eso, corrige este error. Mejor de hecho no lo corriges, verifica que está pasando y le damos, yo te digo para que le desplazé play para que continúe.

L2 (decisión de negocio, verbatim):

> No, no, primero si debe generar un libro fiscal, si debe generar, claro, pero lo va a generar con los datos que nosotros tenemos almacenado. Y no, no se debe permitir. La segunda, la post ochenta se debe imprimir si estás en modo post ochenta. Si no, no, pero tienes que analizar porque en los diferentes metros de facturación. Si es simple, un modal que exitosamente se almacene y genere su libro fiscal y todo, pero para que lleve a la persona, porque como si fue un libro fiscal, lleve cuánto se día, todo eso. Si hubo anulaciones, para que me entiendan, manejo un control para que si ella se pasa ya facturación fiscal, será más fácil porque tiene data y ya sabe cómo viene trabajando el sistema. Pero igualmente esa información tiene que generar a partir de la de la información del sistema. Así es máquina fiscal, vamos a ir trabajando normalmente la información de la máquina fiscal de reporte Z, que es el libro la verdad y se mueve. Si estás con post 58, imprime, y fino, por la post 58 y se genera también el libro fiscal, pero claro, con la data del backing. Y el libro ya con facturación digital, fino, haces tú, hay un PID de reporte Z, con facturación digital lo hace, si no lo hace, y con la información de la base de datos que va a generar ese libro de venta. Si entendés.

L3 (autorización): «haslo».

L5 (cierre de la implementación, 2026-12-06): dos unidades de trabajo, una por
repo, sin push ni merge a las ramas de despliegue.

- Unidad 1 — `ERP_medizin_web`, rama `fix/z-libro-por-modo-facturacion`, 1 commit
  sobre `master` («fix(z): el cierre respeta el modo de facturacion y registra sin
  imprimir»): T1, T2, T3.
  643 líneas de las cuales 342 son tests y 71 este documento; ~230 de código.
- Unidad 2 — `Backend-administrativo`, rama `fix/z-libro-por-modo-facturacion`, 1 commit
  sobre `dev` («fix(z): el cierre sin comprobante fiscal exige libro e informa sus
  anulaciones»): T4, T5.

Deuda abierta, con puntero: `reconstruir_libro_z` carga las facturas del día sólo
por `facturas_del_rango` (rango fiscal), así que un cierre `simple`/`pos80`/
`digital` cuyo primer libro falló queda honestamente `Pendiente` pero el reintento
todavía no puede reconstruirlo (`motivo_para_no_reconstruir` devuelve «el rango
declarado no es fiscal»). Cerrarlo bien es reusar en la reconstrucción el mismo
cálculo de rango del alta, no una copia aproximada por fecha.

L6 (verificación independiente, 2026-12-06): el verificador encontró un bloqueante
en S8 que la primera pasada no cubría. Las anulaciones del cierre se derivaban
**sólo** del bloque fiscal (`invoices.anuladas_count`), y en `simple`/`pos80`/
`digital` ese bloque viene vacío por construcción, así que una venta `SIMPLE-`
anulada sumaba al total sin informarse nunca. Corregido: `ZReportNotesBlock` ganó
`anuladas_count`/`anuladas_total` opcionales, `non_fiscal_sales_block` los calcula
con la misma regla que el bloque fiscal, el present los expone sólo en el bloque
sin comprobante (las notas siguen serializando igual) y la pantalla del POS
muestra la línea. También se corrigieron dos textos que mentían en los modos que
no imprimen: el encabezado decía «Imprime el Z… se guarda la lectura de la
máquina» y el aviso de libro `Pendiente` decía «El papel ya salió».

Deuda que queda abierta, con puntero:
1. `reconstruir_libro_z` carga las facturas del día sólo por `facturas_del_rango`
   (rango fiscal), así que un cierre no fiscal cuyo primer libro falló queda
   honestamente `Pendiente` pero el reintento todavía no lo rearma
   (`motivo_para_no_reconstruir` devuelve «el rango declarado no es fiscal»).
   Cerrarlo bien es reusar en la reconstrucción el mismo cálculo de rango del
   alta, no una copia aproximada por fecha.
2. `ALERTAS_FISCALES_SQL` (`libro_ventas_impl.rs`) y los workers del Z
   (`z_libro_gap.rs`) filtran `invoices.count > 0`, así que ese `Pendiente` no
   fiscal no alerta en ningún lado. Queda en el log.
3. `ZReportHistoryDialog` sigue mostrando `totalSales` (sólo fiscal) como «Ventas
   totales», así que un cierre `simple` se lee como `Bs 0,00` en el historial. El
   dato para arreglarlo (`nonFiscalSales`) todavía no viaja en el listado.

L7 (revisión nativa, 2026-12-06): la revisión del candidato encontró dos defectos
críticos del propio cambio, ambos corregidos dentro del presupuesto de corrección
(160 líneas de diff declaradas, linaje `review-791f286364027e5a`):

1. El aviso de libro `Pendiente` prometía «volvé a registrar y el sistema rearma el
   libro» también en los modos sin comprobante fiscal, donde la reconstrucción del
   backend rechaza el rango no fiscal. Ahora la promesa queda sólo cuando el libro
   sale de la máquina (`fuenteLibro === "maquina"`); en los otros modos dice la
   verdad: no se puede rearmar desde acá.
2. `cierrePorModo` caía en `simple` ante un modo `null`, `undefined` o desconocido,
   y eso le sacaba el papel y la lectura a una farmacia fiscal cuyo perfil todavía no
   cargó, sin decirlo. Primera corrección: resolverlo como terminal que detecta su
   canal. El validador dirigido la rechazó con razón —invertía el riesgo, porque en
   una terminal sin papel el Z habría quedado sin registrar—. Corrección final: un
   modo no resuelto se resuelve con la salida que SIEMPRE registra (libro con datos
   del sistema, sin papel), se marca (`modoNoResuelto`) y la pantalla del resultado
   lo avisa en rojo, además del `console.warn`. No se adivina la farmacia: se
   registra el cierre y se hace visible.

L8 (tres rondas adversariales, 2026-12-06): verificación independiente por mandatos
disjuntos (lógica del POS, lógica del backend, contrato y regresión). Encontraron cinco
defectos propios más tres ajenos que el cambio volvió rutinarios, todos cerrados:

1. El pie del resultado decía «se lee y se imprime por la máquina» en la operación de
   registrar sin imprimir, contradiciendo el encabezado del mismo modal.
2. El mecanismo `modoNoResuelto` era código muerto: `resolveModoFacturacion` es total y
   nunca devuelve nulo. Se retiró; la salida defensiva de `cierrePorModo` vuelve al
   comportamiento previo (terminal fiscal, imprime y detecta canal), que es el lado que
   no pierde papel.
3. En POS-58 el aviso de `print_error` afirmaba «el servicio fiscal no está en esta
   terminal» cuando con canal declarado el servicio no se consulta.
4. El botón de reintento de `print_error` no miraba el modo: un perfil que se refresca
   con el modal abierto podía imprimir desde un modo que no imprime.
5. El reintento de un cierre marcaba `Completo` un libro con cero filas cuando el origen
   era la máquina y el rango no era fiscal. Ahora exige filas para marcar completo.
6. Los textos de `ZReportConfirmDialog` y `ZReportDayWarningDialog` afirmaban que el
   papel del Z ya salió, y se mostraban en `simple`/`digital` donde nunca hubo papel.
   Ahora el aviso depende de si el modo imprime (`imprime`, por defecto `true`).

Descartado tras verificar: el «doble Z el mismo día» es comportamiento deliberado del
backend (S9: un cierre a mediodía y otro a la noche son dos hechos), no un defecto.

L9 (rondas 5 y 6, 2026-12-06): verificación adversarial del último lote de arreglos y
de la seguridad del merge. Sin bloqueantes. Resultados que cambian decisiones:

**Orden de despliegue (no es un detalle).** `Backend-administrativo` primero, o los dos
juntos. Al revés (sólo el POS) el backend viejo todavía no marca `Pendiente` los cierres
sin comprobante fiscal: quedan en `NoAplica` con sus filas escritas —un estado que
contradice la realidad y que ningún reintento repara— y las anulaciones sin comprobante
no se informan, porque las claves nuevas del bloque son `Option` y el backend viejo no
las emite. Nada se rompe ni se pierde, pero el cierre miente. Backend primero sólo
degrada un texto del POS viejo.

**Merge**: las dos ramas entran limpias, sin conflictos, y el árbol fusionado es
byte-idéntico al de la rama (el merge-base es el tip de la rama de despliegue, así que
es fast-forwardable). Ninguna rama de despliegue se movió.

**Carrera aceptada, no corregida.** El pie del resultado y el aviso de éxito leen el
modo vigente en ese render, pero la decisión de imprimir se tomó antes. Si el modo de
la farmacia cambia en el servidor con el modal abierto, un texto puede quedar
desalineado. Se deja así a propósito: las dos alternativas —congelar la decisión al
montar o al arrancar— congelan un perfil que todavía puede no haber cargado, y eso sí
elegiría mal el papel. El daño es un texto, no un dato.

**Dos tests propios que no atrapaban el defecto que nombraban** (probado por mutación):
el del ayudante del reintento pasaba con la guarda quitada y con el ternario invertido
(el `assert.match(/cierre\.imprime/)` lo satisfacía el botón vecino). Reescrito a
exclusividad de ramas: con la guarda rota, ahora sí cae. El del libro vacío usaba
`assert_ne!(Completo)`, que también pasaba si la reparación se volvía un no-op; ahora
afirma identidad del cierre y estado `Pendiente`.

**Hueco que queda declarado**: ningún test de base prueba que una reparación exitosa
pase de `Pendiente` a `Completo`. Se cubre de forma transitiva: el camino de alta usa
el mismo `filas` que devuelve `guardar_libro_z` y su test de base observa `Completo`
con dos filas.

L10 (la regla del dueño sobre los intervalos, 2026-12-06): «nosotros sabemos cuándo se
generó el Z, es decir aunque fue el error... utilizamos esos intervalos: desde el último Z
hasta ese Z que falló, y después del Z que falló hasta el siguiente que falló». Esa es la
regla final de S12, y es la que hace innecesario comparar números de documento.

L11 (notas de crédito, 2026-12-06): el alta ya escribía la nota como fila negativa del
libro; la reconstrucción pasaba lista vacía y el guard rechazaba el cierre. Corregido: los
dos caminos escriben el mismo conjunto. El rechazo por notas queda sólo en el camino de
rango fiscal.

L12 (verificación final, 2026-12-06): el verificador confirmó S12 y S14 en los seis
casos que enumeró —día plano, día con anulada, día con nota, documento fiscal de otra
caja, día mixto y primer cierre con piso ilimitado— y reprodujo el rechazo del caso
roto. Dos avisos, **no corregidos a propósito**:

1. Un cierre que declara un rango fiscal usable **y** ventas sin comprobante se rearma
   por intervalo, y su libro puede traer un documento fiscal más que el que escribió el
   alta. No se toca: en ese caso el alta escribió **menos** filas de las que declara su
   propio bloque, así que el rearme es el que coincide con la declaración. Forzar al
   rearme a reproducir un libro corto sería copiar el defecto. El disparador pide un
   rango fiscal escrito a mano en una farmacia con ventas sin comprobante.
2. Un libro con **al menos una fila** se da por completo sin corroborar la cantidad, así
   que perder sólo la fila de una nota no tiene salida. El alta escribe las filas en una
   sola operación, así que la pérdida parcial no tiene un camino conocido que la
   produzca.

L4 (diagnóstico, 2026-12-06): el flujo del Z nunca consulta `modoFacturacion`
(`ZReportDialog.tsx` resuelve sólo canal detectado) y el registro está atado a
`step === "printed"` (`:392-396`), así que un fallo de impresión impide el alta.
El backend **ya sabe** armar el libro desde el sistema: sin identidad fiscal deduce
`origen = "libro"` y escribe `filas_libro_ventas` sobre las facturas `SIMPLE-`
(`z_reports_impl.rs:1442`). Falta que `exige_libro_del_cierre` reconozca ese cierre,
porque hoy lo deja `NoAplica` y `reparar_libro_si_falta` no lo repara.
