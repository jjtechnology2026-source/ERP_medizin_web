/**
 * Fechas de calendario LOCAL.
 *
 * Para construir un filtro de fecha NO se debe usar `toISOString()`: devuelve la
 * fecha en UTC. En una zona al oeste de UTC (Venezuela, UTC−4) pasadas las 20:00
 * ya devuelve el día siguiente; en una zona al este, a la mañana devuelve el día
 * anterior. Un filtro armado así puede dejar fuera de la lista los documentos
 * recién creados, que es exactamente lo que no queremos cuando alguien revisa el
 * día en curso.
 *
 * El límite superior es el peligroso: si el reloj de la PC está atrasado, una
 * fecha "hasta" calculada con ese reloj esconde lo recién emitido. Por eso las
 * pantallas de listado no deberían poner un "hasta" por defecto.
 *
 * Un filtro o un bucket de MES tiene el mismo problema que el día: el mes del panel
 * se deriva del día de Caracas (`localMonthStr`), no de `getMonth()` del navegador.
 * Entre las 20:00 y las 24:00 un `getMonth()` ya está en el mes siguiente.
 *
 * Un filtro de RANGO no se guarda como instante: se guarda como días de calendario
 * de Caracas (`YYYY-MM-DD`) y se convierte a límites de API solo en la frontera del
 * request, con `buildDateRangeParams`. Del 7 al 7 devuelve el día comercial completo
 * (00:00:00.000 → 23:59:59.999 de Caracas), que es la regla del proyecto: los
 * valores de este archivo no dependen del TZ del proceso que los calcula.
 */

/** Fecha local en formato `YYYY-MM-DD`. */
export function localDateStr(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Fecha local de hace `days` días, en formato `YYYY-MM-DD`. */
export function daysAgoStr(days: number, now: Date = new Date()): string {
  return localDateStr(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - days),
  );
}

/**
 * Offset fijo de Venezuela respecto a UTC, en horas (UTC−4). Venezuela no tiene
 * DST desde 2016, así que un offset constante es correcto; es la misma decisión
 * que `fiscal_calendar::VET_UTC_OFFSET_SECS` del backend. Se fija acá y no se lee
 * del reloj/TZ del operador: un cliente fuera de Caracas debe mandar el mismo
 * rango que uno en Caracas.
 */
const CARACAS_UTC_OFFSET_HOURS = -4;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Instante UTC de la medianoche de Caracas del día `day` (`YYYY-MM-DD`),
 * desplazado `addDays` días. 00:00 Caracas equivale a 04:00Z del mismo día.
 */
function caracasMidnightIso(day: string, addDays = 0): string {
  if (!DAY_RE.test(day)) {
    throw new Error(`Día inválido para el límite comercial: "${day}"`);
  }
  const [year, month, date] = day.split("-").map(Number);
  return new Date(
    Date.UTC(
      year,
      month - 1,
      date + addDays,
      -CARACAS_UTC_OFFSET_HOURS,
      0,
      0,
      0,
    ),
  ).toISOString();
}

/**
 * Límite inferior (inclusive) del día comercial Caracas para un filtro
 * `date.start`. `businessDayStartIso("2026-10-06")` = `2026-10-06T04:00:00.000Z`.
 */
export function businessDayStartIso(day: string): string {
  return caracasMidnightIso(day, 0);
}

/**
 * Límite superior del día comercial Caracas para un filtro `date.end`, en el
 * **último milisegundo** del día `day`: `businessDayEndIso("2026-10-06")` =
 * `2026-10-07T03:59:59.999Z`. Sirve tanto para un backend que compara
 * `date < $end` como para uno que compara `date <= $end`.
 */
export function businessDayEndIso(day: string): string {
  return new Date(Date.parse(caracasMidnightIso(day, 1)) - 1).toISOString();
}

/**
 * Límite superior **exclusivo** del día comercial Caracas: la medianoche del día
 * siguiente, `businessDayEndExclusiveIso("2026-12-07")` =
 * `2026-12-08T04:00:00.000Z`. Es el valor correcto para un handler que compara
 * `date < $end`: no deja el hueco sub-milisegundo que dejaría el borde inclusive.
 */
export function businessDayEndExclusiveIso(day: string): string {
  return caracasMidnightIso(day, 1);
}

/**
 * Día de calendario de **Caracas** (`YYYY-MM-DD`) de un instante. Es el «hoy» de
 * los pickers: no se lee del TZ del navegador —un operador fuera de Caracas debe
 * mandar el mismo rango— ni de `toISOString()`, que a las 20:00 ya apunta a mañana.
 */
export function localDayStr(date: Date = new Date()): string {
  // Hora de pared de Caracas = instante + offset (−4h). Leída en UTC da el día
  // local del operador de la farmacia, sin depender del TZ del proceso.
  const shifted = new Date(date.getTime() + CARACAS_UTC_OFFSET_HOURS * 3_600_000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(
    2,
    "0",
  )}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Mes de calendario de **Caracas** (`YYYY-MM`) de un instante, para los buckets y
 * filtros de mes (panel, presets de período). Es el prefijo del día Caracas: una
 * sola regla de zona, no dos. `getMonth()` del navegador marca septiembre a las
 * 22:00 del 31 de agosto y el panel contaba esa orden en el mes siguiente.
 */
export function localMonthStr(date: Date = new Date()): string {
  return localDayStr(date).slice(0, 7);
}

/** Día de calendario Caracas de hace `days` días, en formato `YYYY-MM-DD`. */
export function daysAgoDayStr(days: number, now: Date = new Date()): string {
  return localDayStr(new Date(now.getTime() - days * 86_400_000));
}

/**
 * `YYYY-MM-DD` desplazado `delta` días de calendario. Aritmética pura sobre el
 * string: no pasa por el reloj ni por el TZ del proceso. Falla fuerte ante un día
 * inválido, igual que los límites comerciales.
 */
export function dayStrAddDays(day: string, delta: number): string {
  if (!DAY_RE.test(day)) {
    throw new Error(`Día inválido para la aritmética de días: "${day}"`);
  }
  const [year, month, date] = day.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, date + delta));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(
    2,
    "0",
  )}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

/** Día de la semana de un `YYYY-MM-DD` (0 = domingo), sin depender del TZ. */
export function dayStrWeekday(day: string): number {
  if (!DAY_RE.test(day)) {
    throw new Error(`Día inválido para el día de la semana: "${day}"`);
  }
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay();
}

/**
 * Cómo convierte el handler del backend el día en límites de la query:
 *
 * - `exclusive`: compara `date < $end` → el fin es la medianoche del día siguiente.
 * - `inclusive`: compara `date <= $end` → el fin es el último milisegundo del día.
 * - `day`: parsea el día de calendario (slice de 10 chars / `fiscal_date`) → se
 *   manda el `YYYY-MM-DD` tal cual, sin hora.
 */
export type DateRangeMode = "exclusive" | "inclusive" | "day";

/** Rango elegido por el operador: días de calendario Caracas, vacío = sin límite. */
export interface DateRangeDays {
  desde?: string | null;
  hasta?: string | null;
}

/** Límites listos para la query. Vacío significa «el backend no aplica ese límite». */
export interface DateRangeParams {
  start: string;
  end: string;
}

function rangeBound(day: string, mode: DateRangeMode, edge: "start" | "end"): string {
  if (mode === "day") {
    // Sin hora: el handler mide el día con el prefijo `YYYY-MM-DD`.
    if (!DAY_RE.test(day)) {
      throw new Error(`Día inválido para el filtro de rango: "${day}"`);
    }
    return day;
  }
  if (edge === "start") return businessDayStartIso(day);
  return mode === "inclusive" ? businessDayEndIso(day) : businessDayEndExclusiveIso(day);
}

/**
 * Constructor ÚNICO de los parámetros de un filtro de rango. Todo listado/reporte
 * arma sus límites acá, con el modo que corresponde al operador del handler, y
 * luego solo los renombra a los params de su endpoint (`date.start`, `fecha_desde`,
 * `start_date`, …).
 */
export function buildDateRangeParams(
  range: DateRangeDays,
  mode: DateRangeMode,
): DateRangeParams {
  const desde = (range.desde ?? "").trim();
  const hasta = (range.hasta ?? "").trim();
  return {
    start: desde ? rangeBound(desde, mode, "start") : "",
    end: hasta ? rangeBound(hasta, mode, "end") : "",
  };
}
