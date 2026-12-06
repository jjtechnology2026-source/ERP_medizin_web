// Cierre del Reporte Z por modo de facturación.
//
// El modo lo DECLARA la farmacia; no se detecta. Cada modo cierra distinto y la
// diferencia no es cosmética: cambia si hay papel y de dónde salen los montos del
// libro de ventas.
//
//   fiscal   imprime por la máquina   libro = lectura de la máquina
//   pos80    imprime por la POS-58    libro = datos del sistema
//   simple   no imprime               libro = datos del sistema
//   digital  no imprime               libro = datos del sistema
//
// Antes de esto el diálogo del Z decidía sólo por el canal detectado de la
// terminal, así que una farmacia `simple` -que no debe imprimir nada- terminaba en
// el selector de dispositivos USB de Chrome y su Z nunca se registraba. La regla
// vive acá, y no en el diálogo, por la misma razón que `avisoSinLecturaMaquina`:
// era una decisión tomada por duplicado en el camino de la impresión y en el del
// alta, y las copias se separaron.
//
// Specs: odd/tasks/reporte-z-libro-por-modo.md (S1-S9).

import type { ModoFacturacion } from "../../auth/api/auth.services.ts";

/** Canal que el cierre declara para imprimir. `null` = la terminal sigue detectando. */
export type CanalDeclarado = "pos80" | null;

/** De dónde salen los montos del libro de ventas. */
export type FuenteLibro = "maquina" | "sistema";

export interface CierrePorModo {
  /** `true` cuando el cierre tiene que salir en papel antes de registrarse. */
  imprime: boolean;
  /**
   * Canal con el que se resuelve la impresión.
   *
   * `pos80` se declara -no se detecta- porque el modo ya eligió el papel (mismo
   * criterio que la venta: `resolveTerminalChannel({ declaredChannel: "pos80" })`).
   * `null` deja la detección de siempre, que es lo que `fiscal` necesita: una
   * terminal fiscal con el servicio apagado no cambia de comportamiento.
   */
  canalDeclarado: CanalDeclarado;
  /**
   * Fuente de los montos del libro. Sólo la máquina fiscal presta su lectura; los
   * otros tres modos arman el libro con lo que el sistema ya tiene guardado.
   */
  fuenteLibro: FuenteLibro;
  /** Una línea para que el operador sepa cómo se cerró el día. */
  descripcion: string;
}

const CIERRE_POR_MODO: Record<ModoFacturacion, CierrePorModo> = {
  fiscal: {
    imprime: true,
    canalDeclarado: null,
    fuenteLibro: "maquina",
    descripcion: "Máquina fiscal: el cierre se lee y se imprime por la máquina.",
  },
  pos80: {
    imprime: true,
    canalDeclarado: "pos80",
    fuenteLibro: "sistema",
    descripcion:
      "POS-58: el cierre se imprime por la POS-58 y el libro se arma con los datos del sistema.",
  },
  simple: {
    imprime: false,
    canalDeclarado: null,
    fuenteLibro: "sistema",
    descripcion:
      "Facturación simple: el cierre no imprime y el libro se arma con los datos del sistema.",
  },
  digital: {
    imprime: false,
    canalDeclarado: null,
    fuenteLibro: "sistema",
    descripcion:
      "Facturación digital: el cierre no imprime y el libro se arma con los datos del sistema.",
  },
};

/**
 * Cómo se cierra el día en este modo.
 *
 * Es la única decisión del cierre: si hay papel y de dónde salen los montos del
 * libro. La consumen el arranque del diálogo, el alta y la pantalla de resultado.
 *
 * `modoFacturacion` es total —`resolveModoFacturacion` colapsa cualquier valor
 * desconocido a `fiscal` o `digital` antes de llegar acá—, así que lo de abajo es un
 * guard para quien llame a esta función directamente: el tipo acepta `null` y un
 * quinto modo, y en ese caso el cierre se resuelve como una terminal fiscal, que
 * imprime y deja detectar su canal. El criterio es que un modo que no sabemos leer no
 * puede ser justamente el que menos papel saca.
 *
 * `Object.hasOwn` y no `??`: un modo con nombre de propiedad heredada (`"constructor"`)
 * devolvería un valor del prototipo cuyo `imprime` es `undefined`, y eso se lee como
 * «no imprime».
 */
export function cierrePorModo(modo: ModoFacturacion | null | undefined): CierrePorModo {
  const clave = modo as ModoFacturacion;
  return Object.hasOwn(CIERRE_POR_MODO, clave as string)
    ? CIERRE_POR_MODO[clave]
    : CIERRE_POR_MODO.fiscal;
}
