/**
 * Retardo del filtro de fechas de estadísticas. La queryKey incluye el rango,
 * así que sin este retardo cada `change` del selector (un evento por segmento
 * del día y por cada día que se arrastra) dispara un `SearchOrders?limit=500`.
 *
 * 400 ms es el punto donde un rango escrito a mano ya se siente inmediato y un
 * arrastre sigue emitiendo un único request.
 */
export const statDebounceMs = 400;

export type Debounced<Args extends unknown[]> = ((...args: Args) => void) & {
  cancel: () => void;
};

/**
 * Debounce con `setTimeout`, sin dependencias: la última llamada gana y las
 * intermedias se descartan. `cancel()` es el cleanup del efecto que lo usa, para
 * que desmontar no deje un disparo pendiente.
 *
 * Es una función pura respecto del reloj (todo pasa por `setTimeout`), así que
 * se prueba con los timers falsos de `node --test`.
 */
export function debounce<Args extends unknown[]>(
  fn: (...args: Args) => void,
  waitMs: number,
): Debounced<Args> {
  let timer: ReturnType<typeof setTimeout> | null = null;

  const debounced = (...args: Args) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };

  debounced.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return debounced;
}
