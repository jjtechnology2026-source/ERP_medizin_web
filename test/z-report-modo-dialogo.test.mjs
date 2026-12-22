import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// T2/T3: el dialogo del Z tiene que cerrar distinto segun el modo de facturacion.
//
// La regla pura (`cierrePorModo`, en `lib/z-report-mode`) ya tiene sus propios
// casos. Lo que estos protegen es el CABLEADO del dialogo, que ninguna prueba de
// la regla puede ver: si el efecto de arranque, el alta o la pantalla de
// resultado dejan de leer `cierre`, el modo vuelve a decidirse por el canal
// detectado y una farmacia `simple` termina en el selector de dispositivos USB
// de Chrome, con el Z sin registrar porque la impresora fallo (S1, S2, S9).
//
// Las aserciones son estructurales porque el repo no tiene runner de
// componentes. Cada una recorta primero el bloque que le corresponde (el efecto
// de arranque, el alta, la pantalla de resultado) y asserta DENTRO de ese
// recorte: asi un cambio en otro lugar del archivo no la hace pasar ni fallar
// por accidente.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const dialogo = () => leer("../modules/cash-register/components/ZReportDialog.tsx");

/** Recorta `fuente` desde `desde` hasta `hasta`, ambos incluidos. */
function recorte(fuente, desde, hasta) {
  const inicio = fuente.indexOf(desde);
  assert.notEqual(inicio, -1, `falta el ancla de inicio: ${desde}`);
  const fin = fuente.indexOf(hasta, inicio + desde.length);
  assert.notEqual(fin, -1, `falta el cierre: ${hasta}`);
  return fuente.slice(inicio, fin + hasta.length);
}

/** Cuerpo y dependencias de un hook anclado por su apertura (o por su comentario). */
function bloque(fuente, apertura) {
  const inicio = fuente.indexOf(apertura);
  assert.notEqual(inicio, -1, `falta el bloque: ${apertura}`);
  const finCuerpo = fuente.indexOf("\n  }, [", inicio);
  assert.notEqual(finCuerpo, -1, `el bloque no cierra su cuerpo: ${apertura}`);
  const finDeps = fuente.indexOf(");", finCuerpo);
  assert.notEqual(finDeps, -1, `el bloque no cierra sus dependencias: ${apertura}`);
  return {
    cuerpo: fuente.slice(inicio, finCuerpo),
    deps: fuente.slice(finCuerpo, finDeps),
  };
}

/** La pantalla de resultado (es el ultimo bloque del dialogo, llega hasta el final). */
function pantallaResultado() {
  const fuente = dialogo();
  const inicio = fuente.indexOf('{step === "result" && report && (');
  assert.notEqual(inicio, -1, "falta la pantalla de resultado del cierre");
  return fuente.slice(inicio);
}

const ARRANQUE = "// Arranque unico: imprimir o registrar, nunca las dos cosas.";

test("T2: el cierre se decide con la regla del modo, no con el canal detectado", () => {
  const fuente = dialogo();

  assert.match(
    fuente,
    /import \{ cierrePorModo \} from "@\/modules\/cash-register\/lib\/z-report-mode"/,
    "el dialogo tiene que importar la regla del cierre por modo",
  );
  assert.match(
    fuente,
    /const cierre = useMemo\(\(\) => cierrePorModo\(modoFacturacion\), \[modoFacturacion\]\)/,
    "el cierre se resuelve una sola vez, desde el modo que declara la farmacia",
  );
});

test("T2: un modo que no imprime arranca registrando, nunca imprimiendo", () => {
  const arranque = bloque(dialogo(), ARRANQUE);

  assert.match(
    arranque.cuerpo,
    /if \(mode === "print" && cierre\.imprime\) \{/,
    "el arranque tiene que pedir papel antes de imprimir: sin `cierre.imprime` un simple entra al selector de USB",
  );
  assert.doesNotMatch(
    arranque.cuerpo,
    /if \(mode === "print"\) \{/,
    "imprimir no puede depender solo del boton: el modo decide si hay papel",
  );
  assert.match(
    arranque.cuerpo,
    /await register\(\)/,
    "sin papel el cierre se registra directo: el libro se arma con los datos del sistema",
  );
  assert.match(
    arranque.deps,
    /cierre\.imprime/,
    "el efecto tiene que volver a arrancar si el modo de la farmacia resuelve otro cierre",
  );
});

test("T2: el canal se resuelve con el canal que declara el modo", () => {
  const canal = bloque(dialogo(), "const resolveChannel = useCallback(");

  assert.match(
    canal.cuerpo,
    /resolveTerminalChannel\(\s*cierre\.canalDeclarado\s*\?\s*\{ declaredChannel: cierre\.canalDeclarado \}\s*:\s*\{\},?\s*\)/,
    "POS-58 tiene que declarar su canal: detectar el servicio fiscal en una farmacia pos80 pregunta por una maquina que ese modo no usa",
  );
  assert.match(
    canal.deps,
    /cierre\.canalDeclarado/,
    "el canal declarado es dependencia del resolvedor de canal",
  );
});

test("T2: un modo que no imprime no reusa identidad de impresion", () => {
  const fuente = dialogo();
  const alta = bloque(fuente, "const register = useCallback(");

  assert.match(
    alta.cuerpo,
    /const captureGuardada = cierre\.imprime \? readLastZPrint\(pharmacyId\) : null;/,
    "la captura guardada se lee SOLO si el modo imprime: un simple no puede viajar como Z de maquina por una captura vieja",
  );
  assert.equal(
    (fuente.match(/readLastZPrint\(/g) ?? []).length,
    1,
    "no puede quedar una segunda lectura de la captura sin la guardia del modo",
  );
  assert.match(
    alta.deps,
    /cierre\.imprime/,
    "el alta lee el modo: tiene que declararlo como dependencia",
  );
});

test("T3: las ventas totales del cierre son el total del dia, no solo el bloque fiscal", () => {
  const resultado = pantallaResultado();
  const tarjeta = recorte(resultado, "Ventas totales", "</div>");

  assert.match(
    tarjeta,
    /formatMoney\(totalDelDia\.total\)/,
    "la tarjeta verde tiene que mostrar lo que se vendio en el dia (fiscal + sin comprobante)",
  );
  assert.doesNotMatch(
    tarjeta,
    /report\.totalSales/,
    "total_sales es solo el bloque fiscal: en simple y POS 80 vale cero y le decia al operador que no vendio nada",
  );
  assert.match(
    tarjeta,
    /totalDelDia\.sinComprobante > 0 && totalDelDia\.fiscal > 0/,
    "el desglose «incluye» solo se muestra cuando hay una parte fiscal: con el bloque fiscal en 0 todo el dia es sin comprobante",
  );
  assert.match(
    tarjeta,
    /incluye \{formatMoney\(totalDelDia\.sinComprobante\)\} sin comprobante fiscal/,
    "el operador tiene que ver cuanto del total fue sin comprobante fiscal",
  );
});

// T5 (`odd/tasks/z-report-modos-sin-maquina.md`): el backend ya declara todos los
// documentos del dia en `total_sales` para los modos sin maquina fiscal, asi que el
// total del dia solo se puede armar sabiendo el modo. Sin el, un cierre `simple`
// con la forma nueva sumaba dos veces el dia (Tia Z #58: Bs 338.556,44 en vez de
// Bs 169.278,22).
test("T5: el total del dia del cierre se calcula con el modo de la farmacia", () => {
  const fuente = dialogo();
  assert.match(
    fuente,
    /const totalDelDia = useMemo\(\(\) => totalDelDiaZ\(report \?\? \{\}, modoFacturacion\), \[report, modoFacturacion\]\)/,
    "el total del dia tiene que recibir el modo de la farmacia: sin el, la forma nueva de simple/pos80/digital cuenta doble",
  );
});

test("T3: las anulaciones del rango se ven en la tarjeta de facturas", () => {
  const resultado = pantallaResultado();
  const facturas = recorte(
    resultado,
    "{report.invoices && (",
    "{(report.creditNotes || report.debitNotes)",
  );

  assert.match(
    facturas,
    /\(report\.invoices\.anuladasCount \?\? 0\) > 0/,
    "la linea de anuladas solo aparece cuando hubo anulaciones",
  );
  assert.match(
    facturas,
    /Anuladas: \{report\.invoices\.anuladasCount\}/,
    "el operador tiene que ver cuantas facturas del rango se anularon (S8)",
  );
  assert.match(
    facturas,
    /report\.invoices\.anuladasTotal != null/,
    "el monto anulado es opcional: se muestra solo si el backend lo pudo derivar",
  );
  assert.match(
    facturas,
    /formatMoney\(report\.invoices\.anuladasTotal\)/,
    "el monto anulado se pinta con el formato de plata del dialogo",
  );
});

test("T3: la venta sin comprobante fiscal tiene su propia tarjeta", () => {
  const resultado = pantallaResultado();
  const sinComprobante = recorte(
    resultado,
    "{report.nonFiscalSales &&",
    "{report.taxWithholdingsCount != null &&",
  );

  assert.match(
    sinComprobante,
    /report\.nonFiscalSales\.count > 0/,
    "la tarjeta solo aparece si hubo ventas sin comprobante en el dia",
  );
  assert.match(
    sinComprobante,
    /Sin comprobante fiscal/,
    "la tarjeta nombra el bloque que el operador no ve en el papel fiscal",
  );
  assert.match(
    sinComprobante,
    /\{report\.nonFiscalSales\.count\} docs/,
    "tiene que mostrar cuantos documentos fueron",
  );
  assert.match(
    sinComprobante,
    /formatMoney\(report\.nonFiscalSales\.total\)/,
    "y cuanto sumaron, con el formato de plata del dialogo",
  );
  assert.match(
    sinComprobante,
    /\{report\.nonFiscalSales\.docFrom\} → \{report\.nonFiscalSales\.docTo\}/,
    "y el rango de documentos, para poder cruzarlo con la caja",
  );
});

test("T2: el pie del resultado dice como se cerro el dia, sin mentir", () => {
  const resultado = pantallaResultado();
  const pie = resultado.slice(resultado.indexOf("{cierre.imprime"));

  assert.notEqual(
    resultado.indexOf("{cierre.imprime"),
    -1,
    "el pie del resultado tiene que leer como cierra este modo",
  );
  assert.match(
    pie,
    /cierre\.descripcion/,
    "en un modo que imprime, el pie describe el papel que salio",
  );
  assert.match(
    pie,
    /No se imprimió nada: el libro se armó con los datos del sistema\./,
    "en un modo que no imprime, el pie dice que el libro se armo con los datos del sistema",
  );
  // "No se imprimió nada en esta operación." sigue siendo cierto, pero SOLO para la
  // operación de registro: sin la guarda mentía en pos80 y en fiscal, donde el papel
  // sí salió. La guarda tiene que estar antes del literal.
  const registro = resultado.indexOf('mode === "register"');
  const literal = resultado.indexOf("No se imprimió nada en esta operación.");
  assert.notEqual(literal, -1, "el pie del registro tiene que decir que no se imprimió nada");
  assert.ok(
    registro !== -1 && registro < literal,
    "el literal tiene que estar guardado por `mode === \"register\"`",
  );
});

// S8: si el dia tuvo una venta sin comprobante fiscal que quedo anulada, el cierre
// tiene que decirlo. En los modos que no imprimen NO hay bloque fiscal -sus
// comprobantes son `SIMPLE-`/`POS80-`-, asi que las anulaciones no pueden salir
// solo del bloque de facturas: el operador veria un total que incluye un documento
// anulado sin ninguna explicacion.
test("S8: la tarjeta sin comprobante fiscal informa sus propias anulaciones", () => {
  const fuente = dialogo();
  // El recorte va de la apertura de la tarjeta hasta la tarjeta siguiente: la etiqueta
  // «Sin comprobante fiscal» esta adentro, y la linea de anuladas viene despues.
  const tarjeta = recorte(
    fuente,
    "{report.nonFiscalSales && report.nonFiscalSales.count > 0 && (",
    "{(report.creditNotes || report.debitNotes) && (",
  );
  assert.match(
    tarjeta,
    /\(report\.nonFiscalSales\.anuladasCount \?\? 0\) > 0/,
    "la linea de anuladas sin comprobante no esta anclada al conteo del bloque",
  );
  assert.match(tarjeta, /Anuladas: \{report\.nonFiscalSales\.anuladasCount\}/);
  assert.match(
    tarjeta,
    /formatMoney\(report\.nonFiscalSales\.anuladasTotal\)/,
    "el monto de lo anulado no se muestra",
  );
  // El bloque fiscal no puede ser la unica fuente: en estos modos viene vacio.
  assert.doesNotMatch(tarjeta, /report\.invoices\.anuladasCount/);
});

test("S8: un cierre que no imprimio no puede decir que el papel ya salio", () => {
  const fuente = dialogo();
  const banner = recorte(fuente, 'report.libroEstado === "Pendiente" && (', "Volvé a registrar");
  assert.match(banner, /cierre\.imprime/);
  assert.match(banner, /No salió papel/);
});

// Regla R4 del cierre nativo: en un cierre sin rango fiscal el reintento NO puede
// rearmar el libro (la reconstruccion del backend exige rango fiscal), asi que la
// pantalla no puede prometerlo. La promesa queda solo donde el libro sale de la
// maquina.
test("S8: la promesa de rearmar el libro solo se hace donde el libro sale de la maquina", () => {
  const fuente = dialogo();
  // El recorte llega hasta el aviso siguiente: la rama de la promesa y la de la
  // negacion viven las dos dentro del mismo banner.
  const banner = recorte(fuente, 'report.libroEstado === "Pendiente" && (', "{avisoMaquina && (");
  assert.match(
    banner,
    /cierre\.fuenteLibro === "maquina"/,
    "la promesa de rearmar el libro no esta condicionada a la fuente del libro",
  );
  assert.match(banner, /no se puede rearmar desde acá/);
});

// Regla R1 de la ronda adversarial: el pie del resultado describe lo que ESTA
// operacion hizo. En "registrar en libro de ventas" nunca se imprime nada, ni en una
// farmacia fiscal: decir ahi "se lee y se imprime por la maquina" contradice el
// propio encabezado del modal ("Solo registra el Z. No imprime nada.").
test("S6: el pie del resultado no dice que imprimio cuando la operacion solo registro", () => {
  const fuente = dialogo();
  const pie = recorte(
    fuente,
    '<p className="text-[11px] font-bold text-slate-400 text-center">',
    "No se imprimió nada: el libro se armó con los datos del sistema.",
  );
  assert.match(
    pie,
    /mode === "register"/,
    "el pie no distingue la operacion de registro manual",
  );
  assert.match(
    pie,
    /No se imprimió nada en esta operación/,
    "en la operacion de registro el pie tiene que decir que no se imprimio",
  );
});

// Un perfil puede refrescarse con el modal abierto (otra pestana, re-login). Si el
// modo pasa a uno que no imprime, el boton de reintento no puede seguir imprimiendo.
test("S9: el reintento de print_error no imprime en un modo que no imprime", () => {
  const fuente = dialogo();
  const reintento = recorte(
    fuente,
    "onClick={() => void",
    "Reintentar en la máquina fiscal",
  );
  assert.match(reintento, /cierre\.imprime \? printByChannel\(\) : register\(\)/);
  assert.match(reintento, /!cierre\.imprime/);
});

// Ronda 5: el ayudante del reintento tiene que ser un ternario EXCLUSIVO. Un
// `assert.match(/cierre\.imprime/)` no alcanza: el boton de reintento, dentro del
// mismo recorte, tambien lee `cierre.imprime`. Probado por mutacion: quitando la
// guarda del parrafo (o invirtiendo el ternario) la version floja seguia en verde.
test("S9: el ayudante del reintento es un ternario exclusivo por cierre.imprime", () => {
  const fuente = dialogo();
  const ayuda = recorte(
    fuente,
    // El ayudante vive DESPUES de los botones, asi que el recorte es la pantalla
    // entera de print_error y no un pedazo.
    '{step === "print_error" && (',
    '{step === "printed" && (',
  );
  assert.match(
    ayuda,
    /\{cierre\.imprime\s*\?\s*"Al reintentar se vuelve a detectar el canal de esta terminal\. Imprimir el Z tampoco lo registra en el libro de ventas\."\s*:\s*"Al reintentar se registra el cierre con los datos del sistema, sin imprimir nada\."\}/,
    "las dos frases del ayudante tienen que ser ramas excluyentes de cierre.imprime",
  );
});

// Ronda 4: con canal declarado el servicio fiscal no se consulto, asi que el aviso
// del camino exitoso tampoco puede afirmar que no esta.
test("S4: el aviso de exito de la POS-58 no afirma el estado del servicio fiscal", () => {
  const fuente = dialogo();
  const aviso = recorte(fuente, 'printedVia === "pos80"', 'Salió por la máquina fiscal.');
  assert.match(aviso, /cierre\.canalDeclarado === "pos80"/);
  assert.match(aviso, /como manda el modo de facturación de la farmacia/);
});

// T11/S13: el HISTORIAL del Z. El resultado del cierre ya muestra el total del dia,
// pero el historial seguia pintando `totalSales` —el bloque fiscal— como «Ventas
// totales»: un cierre de una farmacia `simple`/`pos80`/`digital` se leia «Bs 0,00»
// en un dia que si vendio. La regla ya existe (`totalDelDiaZ`); lo que estos casos
// protegen es que el historial la USE, en el detalle y en las dos filas del listado,
// y que ninguna vuelva al campo fiscal crudo.
const historial = () => leer("../modules/cash-register/components/ZReportHistoryDialog.tsx");

test("T11: el detalle del historial muestra el total del dia, no el bloque fiscal", () => {
  const fuente = historial();

  assert.match(
    fuente,
    /import \{ totalDelDiaZ \} from "@\/modules\/cash-register\/lib\/z-report"/,
    "el historial tiene que reusar la regla del total del dia, no escribir otra suma",
  );
  assert.match(
    fuente,
    /const totalDelDia = useMemo\(\(\) => totalDelDiaZ\(selectedReport \?\? \{\}, modoFacturacion\), \[selectedReport, modoFacturacion\]\)/,
    "el total del dia se resuelve una sola vez, desde el cierre abierto y con el modo de la farmacia",
  );

  const tarjeta = recorte(fuente, "Ventas totales", "</div>");
  assert.match(
    tarjeta,
    /formatMoney\(totalDelDia\.total\)/,
    "la tarjeta verde tiene que mostrar lo que se vendio en el dia (fiscal + sin comprobante)",
  );
  assert.doesNotMatch(
    tarjeta,
    /selectedReport\.totalSales/,
    "total_sales es solo el bloque fiscal: en simple y POS 80 vale cero",
  );
  assert.match(
    tarjeta,
    /totalDelDia\.sinComprobante > 0 && totalDelDia\.fiscal > 0/,
    "misma condicion que la pantalla del cierre: sin parte fiscal no hay nada que «incluya»",
  );
  assert.match(
    tarjeta,
    /incluye \{formatMoney\(totalDelDia\.sinComprobante\)\} sin comprobante fiscal/,
    "misma frase que la pantalla del cierre, para que el historial se lea igual",
  );
});

// T5: el historial tiene que pasarle el modo a la regla igual que el cierre. El
// modo lo declara la farmacia en el perfil, y es el mismo que usa el dialogo del Z.
test("T11/T5: el historial calcula el total del dia con el modo de la farmacia", () => {
  const fuente = historial();
  assert.match(
    fuente,
    /import \{ resolveModoFacturacion \} from "@\/modules\/auth\/api\/auth\.services"/,
    "el historial tiene que resolver el modo de la farmacia, igual que el cierre",
  );
  assert.match(
    fuente,
    /const modoFacturacion = resolveModoFacturacion\(profile\)/,
    "el modo sale del perfil de la farmacia, no del canal detectado",
  );
  assert.equal(
    (fuente.match(/formatMoney\(totalDelDiaZ\(r, modoFacturacion\)\.total\)/g) ?? []).length,
    2,
    "las dos filas del listado tienen que pasarle el modo a la regla del dia",
  );
});

test("T11: las dos filas del listado arman su total con la regla del dia", () => {
  const fuente = historial();

  assert.doesNotMatch(
    fuente,
    /formatMoney\((r|selectedReport)\.totalSales\)/,
    "ninguna fila puede pintar el campo fiscal crudo como total de ventas",
  );
  assert.equal(
    (fuente.match(/formatMoney\(totalDelDiaZ\(r, modoFacturacion\)\.total\)/g) ?? []).length,
    2,
    "la tarjeta del telefono y la fila de la tabla tienen que usar la regla del dia",
  );
});

// El bloque sin comprobante puede no llegar todavia (el listado no lo publica hasta
// que el backend lo acompañe). Faltar no puede convertirse en un cero inventado ni
// en un total sin explicacion: las anulaciones se leen del bloque, guardadas.
test("T11: las anulaciones del historial se leen del bloque sin comprobante", () => {
  const fuente = historial();
  const bloque = recorte(
    fuente,
    "{selectedReport.nonFiscalSales && selectedReport.nonFiscalSales.count > 0 && (",
    "(selectedReport.creditNotes || selectedReport.debitNotes",
  );

  assert.match(
    bloque,
    /\(selectedReport\.nonFiscalSales\.anuladasCount \?\? 0\) > 0/,
    "sin anulaciones no se muestra la linea, y sin bloque no se inventa un cero",
  );
  assert.match(bloque, /Anuladas: \{selectedReport\.nonFiscalSales\.anuladasCount\}/);
  assert.match(
    bloque,
    /selectedReport\.nonFiscalSales\.anuladasTotal != null/,
    "el monto anulado es opcional: se muestra solo si el backend lo pudo derivar",
  );
  assert.match(bloque, /formatMoney\(selectedReport\.nonFiscalSales\.anuladasTotal\)/);
});

// El present del listado es plano y no trae el bloque; el alta si. El parser tiene
// que entender el anidado cuando llegue y conservar la forma plana que publica hoy,
// porque el backend companion puede no estar.
test("T11: el parser del listado entiende el bloque anidado y conserva la forma plana", () => {
  const servicio = leer("../modules/cash-register/api/fiscal-z-report.service.ts");

  assert.match(
    servicio,
    /nonFiscalSales: parseNonFiscalSales\(m\)/,
    "el listado tiene que resolver el bloque con la regla unica del parser",
  );

  const bloque = recorte(servicio, "function parseNonFiscalSales(", "\n}");
  assert.match(
    bloque,
    /parseDocRange\(m\["non_fiscal_sales"\] \?\? m\["nonFiscalSales"\]\)/,
    "el bloque anidado es el mismo que publica el alta: se acepta snake y camel",
  );
  assert.match(bloque, /m\["non_fiscal_sales_count"\]/, "la forma plana que se publica hoy se perdio");
  assert.match(bloque, /m\["non_fiscal_sales_total"\]/, "la forma plana que se publica hoy se perdio");
  assert.ok(
    bloque.indexOf('m["non_fiscal_sales"]') < bloque.indexOf('m["non_fiscal_sales_count"]'),
    "el bloque anidado tiene que intentarse primero: trae el rango y las anulaciones",
  );
});

// S1/S5/S7: el alta del Z tiene que viajar con la sesion de caja vigente aunque
// se haya cargado despues del primer render; sin la dependencia quedaba null y el
// backend armaba el libro sin acotar la sesion.
test("T2/S7: el alta del Z depende de sesionCajaId vigente", () => {
  const alta = bloque(dialogo(), "const register = useCallback(");
  assert.match(
    alta.deps,
    /sesionCajaId/,
    "el callback register debe rearmarse cuando cambia la sesion activa",
  );
});

