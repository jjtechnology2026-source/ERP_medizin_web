"use client";

import { useEffect, useState } from "react";
import { debounce } from "./debounce";

/**
 * El valor, retrasado: devuelve `value` sólo después de que dejó de cambiar por
 * `delayMs`. Lo que lo consume (la queryKey de estadísticas) no se mueve
 * mientras el usuario sigue arrastrando o escribiendo el rango.
 *
 * El primer valor se devuelve sin esperar, así la pantalla pide los datos al
 * entrar en vez de mostrar el estado vacío durante `delayMs`.
 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);

  useEffect(() => {
    if (Object.is(settled, value)) return;
    const run = debounce(() => setSettled(value), delayMs);
    run();
    return run.cancel;
  }, [value, delayMs, settled]);

  return settled;
}
