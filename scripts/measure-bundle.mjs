#!/usr/bin/env node
/**
 * Mide lo que el navegador descarga al entrar a una ruta, leyendo el HTML
 * prerenderizado de `.next/server/app/<ruta>.html` y sumando sus chunks.
 *
 * Por qué así: Turbopack no imprime tamaños por ruta, y `next build` sólo da el
 * total. La suma de los chunks que el HTML referencia es la única cifra que se
 * puede comparar antes/después y que además se puede verificar en producción
 * (bajando el HTML real y mirando los mismos archivos).
 *
 * Uso:
 *   pnpm build                 # siempre con .next limpio: un build sucio mete ~100 KB de ruido
 *   node scripts/measure-bundle.mjs /caja-ventas /marketplace /panel /facturas
 *   MEASURE_VERBOSE=1 node scripts/measure-bundle.mjs /panel   # top de chunks
 *   MEASURE_ALL=1 node scripts/measure-bundle.mjs              # las 18 rutas
 *
 * El número que importa es la columna `gzip`: es lo que viaja por la red.
 */
import { readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const TODAS_LAS_RUTAS = [
  "/",
  "/auditoria",
  "/caja-ventas",
  "/cierre-caja",
  "/configuraciones",
  "/escaner",
  "/estadisticas",
  "/facturas",
  "/marketplace",
  "/mas",
  "/panel",
  "/productos",
  "/registro-ordenes",
  "/reportes",
];

const rutas = process.argv.length > 2
  ? process.argv.slice(2)
  : process.env.MEASURE_ALL
    ? TODAS_LAS_RUTAS
    : TODAS_LAS_RUTAS;

/** `/_next/static/chunks/a.js` → `.next/static/chunks/a.js` */
const aArchivoLocal = (ref) => join(ROOT, ".next", ref.replace(/^\/_next\//, ""));

const htmlDe = (ruta) =>
  join(ROOT, ".next/server/app", (ruta === "/" ? "index" : ruta.replace(/^\//, "")) + ".html");

let fallo = false;

for (const ruta of rutas) {
  const htmlPath = htmlDe(ruta);
  if (!existsSync(htmlPath)) {
    console.log(`${ruta.padEnd(16)} sin HTML: falta construir (${htmlPath})`);
    fallo = true;
    continue;
  }

  const html = readFileSync(htmlPath, "utf8");
  const refs = new Set(
    [...html.matchAll(/\/_next\/static\/chunks\/[^"'\s\\]+?\.js/g)].map((m) => m[0]),
  );

  let crudo = 0;
  let gzip = 0;
  const chunks = [];
  for (const ref of refs) {
    const archivo = aArchivoLocal(ref);
    if (!existsSync(archivo)) continue;
    const buf = readFileSync(archivo);
    const gz = gzipSync(buf, { level: 9 }).length;
    crudo += buf.length;
    gzip += gz;
    chunks.push({ ref, crudo: buf.length, gzip: gz });
  }

  chunks.sort((a, b) => b.gzip - a.gzip);
  console.log(
    `${ruta.padEnd(16)} ${String(refs.size).padStart(3)} chunks  crudo ${(crudo / 1024).toFixed(0).padStart(5)} KB  gzip ${(gzip / 1024).toFixed(0).padStart(4)} KB`,
  );

  if (process.env.MEASURE_VERBOSE) {
    for (const c of chunks.slice(0, 10)) {
      console.log(`   ${(c.gzip / 1024).toFixed(1).padStart(6)} KB gz  ${(c.crudo / 1024).toFixed(0).padStart(5)} KB  ${c.ref}`);
    }
  }
}

// Un fallo de medición no puede pasar por "no cambió": lo dice y sale con error.
if (fallo) process.exitCode = 1;
