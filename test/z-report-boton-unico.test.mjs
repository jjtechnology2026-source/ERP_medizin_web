import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  evaluateZReportDayGuard,
} from "../modules/cash-register/lib/z-report-day-guard.ts";
import {
  Z_REPAIR_EXIT_LABEL,
  Z_REPAIR_EXIT_LABEL_SIN_PAPEL,
  zRepairExit,
} from "../modules/cash-register/lib/z-report-repair-exit.ts";
import { cierrePorModo } from "../modules/cash-register/lib/z-report-mode.ts";

// S1: el cierre fiscal se dispara desde UN solo boton de la tarjeta.
//
// Imprimir el Z ya registra el libro en el mismo paso, asi que el boton suelto
// "Registrar en libro de ventas" repetia al nivel de la pantalla una capacidad
// que es excepcional: cargar un Z que ya salio en papel o reparar un cierre
// cuyo libro quedo pendiente.
//
// Lo que estos casos protegen es que al unificar (a) no se caiga el camino de
// reparacion y (b) no se saltee la guardia "un solo Z por dia". El caso que
// motiva S2 es concreto: si la salida de reparacion solo se ofrece con el dia
// limpio, el aviso "ya se emitio un Z hoy" manda a imprimir un SEGUNDO papel,
// que es lo que no se puede deshacer.
//
// Las aserciones sobre componentes son estructurales porque el repo no tiene
// runner de componentes: se anclan al elemento JSX y a la condicion de render
// (no al archivo entero), para que no puedan pasar por texto que vive en otro
// componente.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

const card = () => leer("../modules/settings/components/FiscalConfigCard.tsx");
const confirmacion = () => leer("../modules/cash-register/components/ZReportConfirmDialog.tsx");
const aviso = () => leer("../modules/cash-register/components/ZReportDayWarningDialog.tsx");
const dialogo = () => leer("../modules/cash-register/components/ZReportDialog.tsx");

const cuantos = (texto, patron) => (texto.match(patron) ?? []).length;

/** Texto de UN elemento JSX, desde `<Tag` hasta su `/>`. */
function etiqueta(fuente, tag) {
  const inicio = fuente.indexOf(`<${tag}`);
  assert.notEqual(inicio, -1, `falta el elemento <${tag}> en la tarjeta`);
  const fin = fuente.indexOf("/>", inicio);
  assert.notEqual(fin, -1, `el elemento <${tag}> no cierra`);
  return fuente.slice(inicio, fin + 2);
}

/** Recorta `fuente` desde `desde` hasta `hasta`, ambos incluidos. */
function recorte(fuente, desde, hasta) {
  const inicio = fuente.indexOf(desde);
  assert.notEqual(inicio, -1, `falta el ancla de inicio: ${desde}`);
  const fin = fuente.indexOf(hasta, inicio + desde.length);
  assert.notEqual(fin, -1, `falta el cierre: ${hasta}`);
  return fuente.slice(inicio, fin + hasta.length);
}

/** Rama de render de la salida "registrar solo el libro", hasta su </button>. */
function salidaRegistro(fuente) {
  const marca = "{exit && (";
  const inicio = fuente.indexOf(marca);
  assert.notEqual(inicio, -1, "falta la salida de reparacion condicionada por offerRegister");
  const fin = fuente.indexOf("</button>", inicio);
  assert.notEqual(fin, -1, "la salida de reparacion no cierra su boton");
  return fuente.slice(inicio, fin + "</button>".length);
}

const PHARM = "pharm-1";
const HOY = "2026-11-14";
const SERIAL = "Z1F1234567";
const OTRA_MAQUINA = "Z1F9999999";

/** Un reporte Z del dia, tal como lo devuelve el listado del backend. */
const reporte = (over = {}) => ({ zNumber: 42, fiscalSerial: SERIAL, fiscalDate: HOY, ...over });

const guardia = (over = {}) =>
  evaluateZReportDayGuard({
    fetchOk: true,
    reports: [],
    machineSerial: SERIAL,
    pharmacyId: PHARM,
    fiscalDate: HOY,
    preferSerial: true,
    operation: "print",
    evidence: { printedToday: false, bookRegisteredToday: false },
    ...over,
  });

test("S1: la tarjeta tiene un solo disparador del reporte Z", () => {
  const fuente = card();

  assert.equal(
    cuantos(fuente, /onClick=\{\(\) => void requestZReport\("print"\)\}/g),
    1,
    "el reporte Z se dispara desde un unico boton",
  );
  assert.doesNotMatch(
    fuente,
    /onClick=\{\(\) => void requestZReport\("register"\)\}/,
    "registrar sin imprimir ya no es un boton suelto al mismo nivel",
  );
  // El boton viejo se pintaba con su propio estado de espera: si ese render
  // sigue ahi, la pantalla todavia tiene dos botones.
  assert.doesNotMatch(
    fuente,
    /zGuardBusy === "register"/,
    "no queda un segundo boton con su propio 'Verificando el dia...'",
  );
});

test("S1: los dos modales comparten UN handler de reparacion", () => {
  const fuente = card();

  // Anclado a cada elemento: el handler del aviso no puede pasar por estar
  // presente en la confirmacion.
  assert.match(
    etiqueta(fuente, "ZReportDayWarningDialog"),
    /onChooseRegister=\{chooseZRegister\}/,
    "el aviso del dia tiene que ofrecer 'solo registrar el libro'",
  );
  assert.match(
    etiqueta(fuente, "ZReportConfirmDialog"),
    /onChooseRegister=\{chooseZRegister\}/,
    "la confirmacion del dia limpio tambien, con el mismo handler",
  );

  // Una sola definicion de la regla de reingreso, no una copia por modal.
  assert.equal(
    cuantos(fuente, /void requestZReport\("register"\)/g),
    1,
    "el reingreso por la guardia se define una sola vez",
  );
  assert.match(
    fuente,
    /const chooseZRegister = useCallback\(\(\) => \{[\s\S]*?setZGuard\(null\);[\s\S]*?setConfirmZ\(null\);[\s\S]*?requestZReport\("register"\)/,
    "el handler cierra los dos modales antes de disparar la guardia",
  );
  assert.doesNotMatch(
    fuente,
    /setShowZReport\("register"\)/,
    "registrar sin imprimir no puede abrir el dialogo salteando la guardia",
  );
});

test("S1: los dos modales pintan la salida desde la regla compartida", () => {
  for (const [nombre, fuente] of [
    ["la confirmacion", confirmacion()],
    ["el aviso", aviso()],
  ]) {
    assert.match(
      fuente,
      /const exit = zRepairExit\(mode, onChooseRegister, imprime\)/,
      `${nombre} tiene que recibir la salida ya decidida`,
    );
    const boton = salidaRegistro(fuente);
    assert.match(
      boton,
      /onClick=\{exit\.onChooseRegister\}/,
      `${nombre} tiene que conectar el enganche que le dieron`,
    );
    // El texto sale de la regla, no de un literal copiado en cada modal.
    assert.match(boton, /\{exit\.label\}/, `${nombre} tiene que pintar el label de la salida`);
    assert.doesNotMatch(
      boton,
      /El papel del Z ya salió/,
      `${nombre} no puede volver a escribir el texto a mano`,
    );
  }
});

// Estados con los que la persona entra al cierre por el boton que imprime. En
// TODOS tiene que poder elegir registrar solo el libro: si la salida aparece
// solo con el dia limpio, el aviso "ya se emitio un Z hoy" deja como unica
// continuacion imprimir un segundo papel.
//
// Los escenarios y su modal estan tomados del evaluador real, no inventados:
// con el serial de esta maquina legible, un Z de OTRA maquina es "sin Z para
// esta caja" y cae en la confirmacion simple.
const ESCENARIOS = [
  { caso: "el dia esta limpio", fixture: {}, avisa: false },
  {
    caso: "el Z ya salio en esta maquina y el libro quedo pendiente",
    fixture: { reports: [reporte()] },
    avisa: true,
  },
  {
    caso: "el libro se cargo hoy sin imprimir (bookOnly)",
    fixture: {
      reports: [reporte()],
      evidence: { printedToday: false, bookRegisteredToday: true },
    },
    avisa: true,
  },
  {
    caso: "el Z del dia salio por la POS80 (serial sintetico)",
    // buildFallbackZReport arma el sintetico como `${pharmacyId}-${fecha}-${z}`.
    fixture: { reports: [reporte({ zNumber: null, fiscalSerial: `${PHARM}-${HOY}-42` })] },
    avisa: true,
  },
  {
    caso: "no se pudo leer el serial de esta maquina",
    fixture: { machineSerial: null, reports: [reporte({ fiscalSerial: OTRA_MAQUINA })] },
    avisa: true,
  },
  {
    caso: "facturacion digital: no hay maquina que distinguir",
    fixture: { preferSerial: false, reports: [reporte({ fiscalSerial: OTRA_MAQUINA })] },
    avisa: true,
  },
  {
    caso: "el listado del dia no respondio",
    fixture: { fetchOk: false },
    avisa: true,
  },
  {
    // Control: el Z de hoy es de otra maquina fiscal. La guardia deja pasar
    // esta caja y tiene que ofrecer la reparacion igual.
    caso: "el Z de hoy salio en otra maquina fiscal",
    fixture: { reports: [reporte({ fiscalSerial: OTRA_MAQUINA })] },
    avisa: false,
  },
];

for (const { caso, fixture, avisa } of ESCENARIOS) {
  test(`S2: la reparacion sigue alcanzable por el boton que imprime — ${caso}`, () => {
    const result = guardia(fixture);

    // La tarjeta abre el aviso cuando la guardia no vuelve limpia.
    assert.equal(result.status !== "none", avisa, "el modal no es el esperado");
    assert.notEqual(
      zRepairExit("print", () => {}),
      null,
      "sin la salida de reparacion la unica continuacion es imprimir un segundo Z",
    );
  });
}

test("S2: la salida de reparacion es una decision probable sin renderer", () => {
  const enganche = () => {};
  const salida = zRepairExit("print", enganche);

  assert.deepEqual(salida, {
    label: "El papel del Z ya salió: registrar solo en el libro de ventas",
    onChooseRegister: enganche,
  });
  assert.equal(salida.label, Z_REPAIR_EXIT_LABEL);
  // Quien elige la salida es el enganche que ya existe: no se fabrica uno.
  assert.equal(salida.onChooseRegister, enganche);
});

test("S2: registrar no se ofrece a si mismo", () => {
  // El camino de reparacion ya viene de elegir "solo registrar": volver a
  // ofrecerlo no aporta y deja un boton que no hace nada nuevo.
  assert.equal(zRepairExit("register", () => {}), null);
});

test("S2: sin enganche no hay salida", () => {
  // Un boton sin accion es peor que ninguno: el modal no puede pintar la salida
  // si el padre no le dio el camino de reingreso.
  assert.equal(zRepairExit("print", undefined), null);
});

test("S2: la regla de la salida vive en un solo lugar", () => {
  // Duplicarla (una copia por modal) es como se desincronizo la primera vez.
  assert.doesNotMatch(
    card(),
    /offersZRegisterRepair/,
    "la tarjeta no decide la salida: la reciben los modales",
  );
  for (const [nombre, fuente] of [
    ["la confirmacion", confirmacion()],
    ["el aviso", aviso()],
  ]) {
    assert.match(
      fuente,
      /const exit = zRepairExit\(mode, onChooseRegister, imprime\)/,
      `${nombre} tiene que recibir la salida ya decidida`,
    );
    assert.doesNotMatch(
      fuente,
      /offersZRegisterRepair/,
      `${nombre} no puede tener su propia copia de la regla`,
    );
  }
});

// Cada modal tiene que recibir el modo que la guardia resolvio. Un modo fijo
// (p. ej. `mode="register"` en el aviso) apaga `offersZRegisterRepair` y borra
// la salida de reparacion en TODOS los estados reales sin romper nada mas: es
// el defecto S2 entrando por la puerta de atras.
test("S2: cada modal recibe el modo que resolvio la guardia", () => {
  const fuente = card();

  assert.match(
    etiqueta(fuente, "ZReportDayWarningDialog"),
    /mode=\{zGuard\.mode\}/,
    "un modo fijo en el aviso borra la salida de reparacion",
  );
  assert.match(
    etiqueta(fuente, "ZReportConfirmDialog"),
    /mode=\{confirmZ\}/,
    "la confirmacion tiene que recibir el modo pendiente",
  );
});

// --- La bandera "imprime" del cierre (S1, S4, S9) --------------------------
//
// La confirmacion del Z y el aviso del dia se abren en TODOS los cierres,
// incluidos `simple` y `digital`, donde no hay papel, no hay lectura de la
// maquina y no hay impresion que pueda fallar. Los dos textos afirmaban que el Z
// ya salio impreso. La bandera sale de la tarjeta con la misma regla del cierre
// (`cierrePorModo`) y SOLO cambia la copia: que botones se pintan, que operaciones
// se disparan y cuando la salida de reparacion es `null` no se toca.

const SIN_PAPEL = "Registrar solo en el libro de ventas (este modo no imprime)";

test("S1: la salida de reparacion no dice que salio un papel donde nunca lo hay", () => {
  const enganche = () => {};
  const salida = zRepairExit("print", enganche, false);

  assert.deepEqual(salida, { label: SIN_PAPEL, onChooseRegister: enganche });
  assert.equal(salida.label, Z_REPAIR_EXIT_LABEL_SIN_PAPEL);
  assert.doesNotMatch(
    salida.label,
    /papel del Z ya salió/,
    "en un modo que no imprime no hay papel que haya salido",
  );
  // Si las dos etiquetas fueran la misma, la bandera no cambiaria nada.
  assert.notEqual(Z_REPAIR_EXIT_LABEL_SIN_PAPEL, Z_REPAIR_EXIT_LABEL);
});

test("S1: el modo que no imprime no gana ni pierde salidas", () => {
  // Las condiciones de `null` son las de siempre: la bandera solo elige el texto.
  assert.equal(zRepairExit("register", () => {}, false), null);
  assert.equal(zRepairExit("print", undefined, false), null);
  // Y el default sigue siendo el papel: un llamador que no pasa la bandera no cambia.
  assert.equal(zRepairExit("print", () => {}).label, Z_REPAIR_EXIT_LABEL);
  assert.equal(zRepairExit("print", () => {}, true).label, Z_REPAIR_EXIT_LABEL);
});

test("S1/S4: la tarjeta deriva el papel de la misma regla que el dialogo del Z", () => {
  const fuente = card();

  assert.match(
    fuente,
    /import \{ cierrePorModo \} from "@\/modules\/cash-register\/lib\/z-report-mode"/,
    "la tarjeta no puede tener su propia copia de la regla del cierre",
  );
  assert.match(
    fuente,
    /import \{ resolveModoFacturacion \} from "@\/modules\/auth\/api\/auth.services"/,
    "el modo se resuelve con la funcion del perfil, igual que el dialogo del Z",
  );
  assert.match(
    fuente,
    /const cierreZ = cierrePorModo\(resolveModoFacturacion\(perfil\)\)/,
    "la tarjeta tiene que calcular el cierre de la farmacia una sola vez",
  );
  assert.match(
    etiqueta(fuente, "ZReportConfirmDialog"),
    /imprime=\{cierreZ\.imprime\}/,
    "la confirmacion tiene que saber si esta farmacia imprime",
  );
  assert.match(
    etiqueta(fuente, "ZReportDayWarningDialog"),
    /imprime=\{cierreZ\.imprime\}/,
    "el aviso del dia tambien",
  );
  // La regla que se consume: papel solo donde el modo lo declara.
  assert.equal(cierrePorModo("pos80").imprime, true, "en pos80 sin papel no hay cierre (S4)");
  assert.equal(cierrePorModo("simple").imprime, false, "simple no imprime (S1)");
  assert.equal(cierrePorModo("digital").imprime, false, "digital no imprime (S1)");
});

test("S1: los dos modales preguntan si su farmacia imprime", () => {
  for (const [nombre, fuente] of [
    ["la confirmacion", confirmacion()],
    ["el aviso", aviso()],
  ]) {
    assert.match(fuente, /imprime\?: boolean/, `${nombre} no recibe la bandera del cierre`);
    assert.match(fuente, /imprime = true/, `${nombre} tiene que imprimir por defecto`);
    assert.match(
      fuente,
      /const exit = zRepairExit\(mode, onChooseRegister, imprime\)/,
      `${nombre} tiene que pasarle la bandera a la salida de reparacion`,
    );
  }
});

test("S1: la confirmacion no promete papel en un modo que no imprime", () => {
  const fuente = confirmacion();

  // La copia sin papel dice lo que pasa de verdad: registra y no imprime nada.
  const sinPapel = recorte(fuente, "const COPY_SIN_PAPEL", "};");
  assert.match(sinPapel, /no se imprime nada/);
  assert.match(sinPapel, /no hay papel que se pueda deshacer/);
  assert.doesNotMatch(sinPapel, /se imprime y se registra/);
  assert.doesNotMatch(sinPapel, /lectura de la máquina/);
  assert.doesNotMatch(sinPapel, /La impresión no se puede deshacer/);

  // Y solo pisa la copia del modo que imprime: `register` queda como esta.
  assert.match(
    fuente,
    /const copy = mode === "print" && !imprime \? \{ \.\.\.COPY\[mode\], \.\.\.COPY_SIN_PAPEL \} : COPY\[mode\]/,
    "la copia sin papel tiene que reemplazar solo la del modo que imprime",
  );

  // El texto del papel sigue intacto (S4, S6).
  const conPapel = recorte(fuente, "print: {", 'confirm: "Sí, sacar el reporte Z"');
  assert.match(conPapel, /se imprime y se registra en el mismo paso/);
  assert.match(conPapel, /La impresión no se puede deshacer/);
});

test("S1: el aviso del dia no dice que salio papel en un modo que no imprime", () => {
  const fuente = aviso();

  assert.match(
    fuente,
    /function matchReason\(\s*result: ZReportDayGuardResult,\s*imprime: boolean,?\s*\)/,
    "la razon del aviso tiene que saber si esta farmacia imprime",
  );
  assert.match(fuente, /const reason = matchReason\(result, imprime\);/);

  // La rama con papel sigue diciendo lo de siempre (S6)...
  assert.match(
    fuente,
    /imprime\s*\?\s*"El Z que ya existe hoy salió por esta misma máquina fiscal\."\s*:\s*"El Z que ya existe hoy se registró desde esta misma caja\."/,
    "la razon de la maquina fiscal no puede perder su texto ni quedarse sin rama sin papel",
  );
  // ...y la del cierre que no imprime no puede afirmar que salio un papel.
  assert.match(
    fuente,
    /imprime\s*\?\s*"El Z del día salió por la POS80[^"]*"\s*:\s*"El Z del día se registró sin papel[^"]*"/,
    "en un modo que no imprime no puede decirse que el Z salio por la POS80",
  );
});

test("S1: ningun texto manda a botones que ya no existen", () => {
  assert.doesNotMatch(
    confirmacion(),
    /botón «Generar reporte Z»/,
    "la confirmacion no puede mandar a un boton que se unifico",
  );
  assert.doesNotMatch(
    dialogo(),
    /desde «Registrar en libro de ventas»/,
    "el dialogo del Z no puede mandar al boton que se unifico",
  );
});
