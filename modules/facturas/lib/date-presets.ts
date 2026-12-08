import { dayStrAddDays, dayStrWeekday, localDayStr } from "@/modules/core/utils/date";

/** The date shortcuts of the invoices filter sheet on a phone (T5). */
export type FacturaDatePreset = "today" | "yesterday" | "week" | "month";

export interface FacturaDateRange {
  /** `YYYY-MM-DD` Caracas calendar day. Empty means "no lower bound". */
  desde: string;
  /** `YYYY-MM-DD` Caracas calendar day. Empty means "no upper bound". */
  hasta: string;
}

/** What the sheet renders, in the order it renders it. */
export const FACTURA_DATE_PRESETS: ReadonlyArray<{
  id: FacturaDatePreset;
  label: string;
}> = [
  { id: "today", label: "Hoy" },
  { id: "yesterday", label: "Ayer" },
  { id: "week", label: "Esta semana" },
  { id: "month", label: "Este mes" },
];

/** Monday of the week of the Caracas day `day`, as a calendar day. */
function mondayOfWeek(day: string): string {
  // `dayStrWeekday` is Sunday-based and the pharmacy counts the week from Monday.
  return dayStrAddDays(day, -((dayStrWeekday(day) + 6) % 7));
}

/**
 * The range one preset applies to the invoice list.
 *
 * Only `yesterday` closes the upper bound: its end is already in the past by
 * construction, so it cannot hide a document that was just emitted. Every other
 * preset leaves `hasta` empty on purpose — a ceiling computed from the PC clock
 * hides the newest invoice when that clock runs behind, which is exactly what
 * `modules/core/utils/date.ts` warns about.
 *
 * Days are the **Caracas** calendar day (`localDayStr`), never the browser's nor
 * `toISOString()`: in Caracas (UTC−4) a UTC-based range past 20:00 already points
 * at tomorrow, and an operator outside Caracas must send the same range.
 */
export function facturaDatePresetRange(
  preset: FacturaDatePreset,
  now: Date = new Date(),
): FacturaDateRange {
  const today = localDayStr(now);

  switch (preset) {
    case "today":
      return { desde: today, hasta: "" };
    case "yesterday": {
      const day = dayStrAddDays(today, -1);
      return { desde: day, hasta: day };
    }
    case "week":
      return { desde: mondayOfWeek(today), hasta: "" };
    case "month":
      return { desde: `${today.slice(0, 7)}-01`, hasta: "" };
  }
}

/** `true` when the stored bounds are exactly the ones the preset would apply. */
export function isFacturaPresetApplied(
  preset: FacturaDatePreset,
  desde: string,
  hasta: string,
  now: Date = new Date(),
): boolean {
  const range = facturaDatePresetRange(preset, now);
  return range.desde === desde && range.hasta === hasta;
}
