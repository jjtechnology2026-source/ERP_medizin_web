import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// S2/S4: reactivar el servicio fiscal desde el ERP.
//
// Un navegador no puede lanzar procesos. Si el servicio está caído, nadie
// atiende 127.0.0.1:8000, así que no existe endpoint que lo reviva: la única
// salida es el protocolo `medizin://fiscal/restart`, que el instalador registra
// en HKCU y que dispara la tarea elevada ya registrada.
//
// Lo que estos casos protegen, y que se rompería en silencio:
//   (a) que el `href` del ERP y el protocolo que registra el instalador sean el
//       MISMO contrato — si uno cambia de nombre, el botón abre nada;
//   (b) que el control solo se ofrezca con el servicio NO vivo, porque con el
//       servicio arriba es un click que no hace nada, y en modo POS 80 el
//       servicio fiscal no participa;
//   (c) que el click no cante éxito: el estado se actualiza con lo que
//       realmente responda `/health`.
//
// Las aserciones sobre el componente son estructurales porque el repo no tiene
// runner de componentes; se anclan al elemento y a su condición de render, no al
// archivo entero, para que no puedan pasar por texto que vive en otro lado.

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");

const card = () => leer("../modules/settings/components/FiscalConfigCard.tsx");
const instalador = () => leer("../public/install-fiscal-service.ps1");

/** Valor del primer `const NOMBRE = "..."` de la tarjeta. */
function constante(fuente, nombre) {
  const match = new RegExp(`const ${nombre}\\s*=\\s*"([^"]+)"`).exec(fuente);
  assert.ok(match, `falta la constante ${nombre}`);
  return match[1];
}

/**
 * Cadencias (segundo argumento) de todos los `setInterval(` de la tarjeta, en
 * orden. Se leen cerrando paréntesis de verdad en vez de con una regex sobre el
 * archivo entero: así el listado es el de los timers reales y no el de cualquier
 * texto que se les parezca.
 */
function cadenciasDelSondeo(fuente) {
  const marca = "setInterval(";
  const salida = [];
  let i = fuente.indexOf(marca);
  while (i !== -1) {
    let j = i + marca.length;
    let profundidad = 0;
    let separador = -1;
    for (; j < fuente.length; j += 1) {
      const c = fuente[j];
      if (c === "(" || c === "[" || c === "{") profundidad += 1;
      else if (c === ")" || c === "]" || c === "}") {
        if (profundidad === 0) break;
        profundidad -= 1;
      } else if (c === "," && profundidad === 0 && separador === -1) separador = j;
    }
    assert.notEqual(separador, -1, "hay un setInterval sin segundo argumento");
    salida.push(fuente.slice(separador + 1, j).trim());
    i = fuente.indexOf(marca, j);
  }
  return salida;
}

/** Bloque de render del control, desde su ancla condicional hasta el cierre. */
function bloqueReactivacion(fuente) {
  const inicio = fuente.indexOf("{/* Reactivación (S2/S4)");
  assert.notEqual(inicio, -1, "falta el bloque de reactivación en la tarjeta");
  const fin = fuente.indexOf("</p>", inicio);
  assert.notEqual(fin, -1, "el bloque de reactivación no cierra su descripción");
  return fuente.slice(inicio, fin);
}

test("el href del ERP y el protocolo del instalador son el mismo contrato", () => {
  const protocolo = constante(card(), "FISCAL_RESTART_PROTOCOL");
  assert.equal(protocolo, "medizin://fiscal/restart");

  // El instalador registra la clave sin esquema ni ruta: `HKCU\...\Classes\medizin`.
  const ps = instalador();
  assert.match(
    ps,
    /HKCU:\\Software\\Classes\\medizin\b/,
    "el instalador no registra la clave medizin:// en HKCU",
  );
  assert.match(ps, /"URL Protocol"/i, "la clave no se declara como URL Protocol");
  assert.equal(
    protocolo.split("://")[0],
    "medizin",
    "el esquema del href no coincide con la clave que registra el instalador",
  );
});

test("el control solo se ofrece con el servicio no vivo", () => {
  const bloque = bloqueReactivacion(card());

  // La condición de render, recortada a la expresión que la decide: se ofrece
  // exactamente cuando el clasificador de canal dice que el servicio no responde.
  const condicion = /\{\((serviceState[^)]*)\)\s*&&\s*\(/.exec(bloque);
  assert.ok(condicion, "no se encontró la condición que decide si se ofrece el control");
  assert.equal(
    condicion[1].trim(),
    'serviceState === "sin_respuesta" || serviceState === "ausente"',
    "el control no se ofrece exactamente con el canal caído",
  );

  // Ni con el servicio vivo ni en modo POS 80: ahí el control no existe.
  assert.doesNotMatch(
    condicion[1],
    /vivo/,
    "el control se ofrece con el servicio vivo, donde el click no hace nada",
  );
  assert.doesNotMatch(
    condicion[1],
    /no_aplica/,
    "el control se ofrece en POS 80, donde el servicio fiscal no participa",
  );
});

test("el control es un ancla real al protocolo, no una navegación por JS", () => {
  const fuente = card();
  const bloque = bloqueReactivacion(fuente);

  assert.match(bloque, /<a\b/, "el control no es un ancla");
  assert.match(
    bloque,
    /href=\{FISCAL_RESTART_PROTOCOL\}/,
    "el ancla no apunta a la constante del protocolo",
  );
  assert.match(bloque, /Reactivar servicio fiscal/, "el control no tiene su etiqueta");

  // Un `window.location` perdería el aviso propio del navegador cuando el
  // protocolo no está registrado.
  assert.doesNotMatch(
    fuente,
    /window\.location\.href\s*=\s*FISCAL_RESTART_PROTOCOL/,
    "el control navega por JS en vez de dejar que el navegador maneje el protocolo",
  );
});

test("el click no canta éxito: se comprueba contra /health", () => {
  const fuente = card();
  const inicio = fuente.indexOf("const handleReactivateService");
  assert.notEqual(inicio, -1, "falta el handler de reactivación");
  const fin = fuente.indexOf("const handleDownloadInstaller", inicio);
  assert.notEqual(fin, -1, "el handler de reactivación no termina");
  const handler = fuente.slice(inicio, fin);

  assert.match(handler, /probeFiscalService\(\)/, "el handler no vuelve a sondear /health");
  assert.match(handler, /REACTIVATE_WINDOW_MS/, "el handler no tiene ventana de comprobación");

  // El mensaje de éxito vive únicamente dentro de la rama que observó `vivo`.
  const exito = handler.indexOf('"El servicio fiscal volvió a responder');
  assert.notEqual(exito, -1, "falta el mensaje de éxito");
  const ramaVivo = handler.lastIndexOf('if (state === "vivo")', exito);
  assert.notEqual(ramaVivo, -1, "el mensaje de éxito no está condicionado a haber visto el servicio vivo");
  assert.ok(ramaVivo < exito, "el éxito se anuncia fuera de la rama que lo comprobó");

  // Y hay un mensaje honesto para cuando no volvió.
  assert.match(
    handler,
    /sigue sin responder/,
    "el handler no dice qué pasó cuando el servicio no volvió",
  );
});

test("el instalador registra el watchdog que levanta el servicio caído", () => {
  const ps = instalador();

  assert.match(ps, /Medizin Fiscal Watchdog/, "el instalador no registra la tarea del watchdog");
  assert.match(ps, /fiscal_watchdog\.ps1/, "el instalador no apunta al script del watchdog");
  assert.match(
    ps,
    /RepetitionInterval/,
    "el watchdog no se registra con repetición: no cubriría una caída con sesión abierta",
  );
  assert.match(
    ps,
    /run_hidden\.vbs/,
    "el watchdog no se lanza por la vía sin consola que usan las otras tareas",
  );
});

// ---------------------------------------------------------------------------
// Endurecimiento del contrato (verificación independiente): estos tres casos
// existen porque las mutaciones siguientes pasaban con la suite en verde.
//   1. agregar un segundo sondeo de /health cada 5 s;
//   2. borrar la limpieza del timer de reactivación al desmontar;
//   3. cambiar el `setInterval` del handler por `null` dejando los textos.
// ---------------------------------------------------------------------------

test("el sondeo de /health a 15 s es uno solo y se corta al desmontar", () => {
  const fuente = card();
  const inicio = fuente.indexOf("const check = () => {");
  assert.notEqual(inicio, -1, "falta el sondeo de estado de la tarjeta");
  const fin = fuente.indexOf("}, [aplicarServicioFiscal]);", inicio);
  assert.notEqual(fin, -1, "el sondeo de estado no cierra su efecto");
  const sondeo = fuente.slice(inicio, fin);

  assert.equal(
    (sondeo.match(/setInterval\(/g) ?? []).length,
    1,
    "el sondeo de estado tiene más de un timer: dos sondeos de /health compiten",
  );
  assert.match(sondeo, /setInterval\(check, 15000\)/, "el sondeo de estado no es cada 15 s");
  assert.match(sondeo, /return \(\) => clearInterval\(timer\);/, "el sondeo de estado no se limpia");

  // Y no hay otro timer que vuelva a sondear el canal con `check`.
  assert.equal(
    (fuente.match(/setInterval\(check,/g) ?? []).length,
    1,
    "hay un segundo sondeo de /health con la misma función: se pisan los estados",
  );
});

test("los timers de la tarjeta son exactamente estos: uno nuevo rompe el contrato", () => {
  // Lista cerrada a propósito: agregar un sondeo duplicado —el caso que pasaba,
  // /health cada 5 s— suma una cadencia y hace fallar este caso.
  assert.deepEqual(cadenciasDelSondeo(card()), [
    "15000", // sondeo de estado: /health -> punto de estado y control
    "15000", // auto-guardado del puerto fiscal (T5 pendiente: se va)
    "3000", // instalación, con el servicio ya arriba
    "2000", // instalación, con el servicio caído
    "REACTIVATE_POLL_MS", // comprobación posterior al click de reactivación
  ]);
});

test("el sondeo de reactivación arranca de verdad y se limpia al desmontar", () => {
  const fuente = card();
  const inicio = fuente.indexOf("const handleReactivateService");
  assert.notEqual(inicio, -1, "falta el handler de reactivación");
  const fin = fuente.indexOf("const handleDownloadInstaller", inicio);
  const handler = fuente.slice(inicio, fin);

  // Un `setInterval` real, con la cadencia de la reactivación: poner `null` y
  // dejar los textos (que es lo que pasaba) ya no alcanza.
  const arranque = /setInterval\(/.exec(handler);
  assert.ok(arranque, "el handler no arranca ningún timer: la reactivación no se comprueba");
  assert.match(
    handler,
    /setInterval\([\s\S]*?, REACTIVATE_POLL_MS\),?\s*;?/,
    "el timer del handler no usa REACTIVATE_POLL_MS",
  );
  assert.match(
    handler,
    /reactivateTimerRef\.current = timer;/,
    "el timer no queda referenciado: no habría nada que limpiar al desmontar",
  );

  // La limpieza de desmontaje, recortada al efecto que la contiene: si se borra,
  // el timer sigue pidiendo /health a una pantalla cerrada.
  const limpieza = /useEffect\(\s*\(\) => \(\) => \{[^}]*clearInterval\(reactivateTimerRef\.current\)[^}]*\},?[\s\S]{0,40}?\);/.exec(fuente);
  assert.ok(limpieza, "no hay efecto de desmontaje que corte el timer de reactivación");
  assert.match(
    limpieza[0],
    /if \(reactivateTimerRef\.current\)/,
    "la limpieza no verifica que haya timer antes de cortarlo",
  );
});

// El espejo lo mantiene `scripts/sync-fiscal-installer.mjs`, que corre antes de
// `dev` y de `build`. Por eso este caso NO compara contra el checkout hermano de
// `service_fiscal`: los dos repos se despliegan por separado y un checkout que no
// tenga el hermano al mismo commit fallaría por algo que no es un defecto. Lo que
// sí es contrato es que el instalador servido por el ERP registre el watchdog y
// el protocolo, porque sin ellos el botón de esta tarjeta no sirve.
test("el instalador servido registra el watchdog y el protocolo", () => {
  const ps = readFileSync(instaladorURL(), "utf8");

  assert.match(ps, /Medizin Fiscal Watchdog/, "el instalador servido no registra la tarea del watchdog");
  assert.match(ps, /fiscal_watchdog\.ps1/, "el instalador servido no apunta al script del watchdog");
  assert.match(
    ps,
    /HKCU:\\Software\\Classes\\medizin\b/,
    "el instalador servido no registra el protocolo medizin:// en HKCU",
  );
  assert.match(ps, /"URL Protocol"/i, "la clave servida no se declara como URL Protocol");
});

function instaladorURL() {
  return new URL("../public/install-fiscal-service.ps1", import.meta.url);
}
