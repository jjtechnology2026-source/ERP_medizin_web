"use client";
import { HiOutlineDocumentReport, HiOutlineBookOpen } from "react-icons/hi";
import type { ZReportMode } from "@/modules/cash-register/components/ZReportDialog";
import { zRepairExit } from "@/modules/cash-register/lib/z-report-repair-exit";

/**
 * Confirmacion previa a cada operacion del cierre.
 *
 * El cierre fiscal se dispara desde UN solo boton de la tarjeta. Imprimir el Z
 * ya registra el libro en el mismo paso, asi que cargar solo el libro es el
 * caso excepcional: un Z que ya salio en papel, o un cierre cuyo libro quedo
 * pendiente. Ese camino no desaparece, se elige aca adentro.
 *
 * Las dos operaciones se disparan solas al abrir su dialogo: no hay donde
 * arrepentirse despues. Este modal es el unico freno, asi que dice exactamente
 * que va a pasar y que NO va a pasar.
 */
interface ZReportConfirmDialogProps {
  mode: ZReportMode;
  onCancel: () => void;
  onConfirm: () => void;
  /**
   * Camino de reparacion: registrar el libro sin imprimir. Cuando llega, la
   * confirmacion del Z lo ofrece como salida secundaria. El llamador tiene que
   * rehacer la guardia del dia con `operation: "register"`; aca no se abre el
   * dialogo directo.
   */
  onChooseRegister?: () => void;
  /**
   * Si el cierre de esta farmacia saca papel. `false` en `simple` y `digital`,
   * donde no se imprime nada, no hay lectura de la máquina y no existe papel que
   * se pueda deshacer. Por defecto `true`: un llamador que no lo pase se comporta
   * exactamente como antes.
   */
  imprime?: boolean;
}

const COPY: Record<
  ZReportMode,
  { title: string; subtitle: string; does: string; doesNot: string; warning: string; confirm: string }
> = {
  print: {
    title: "¿Sacar el reporte Z?",
    subtitle: "Está seguro de que quiere sacar el reporte Z.",
    does: "El reporte Z se imprime y se registra en el mismo paso: se guarda toda la lectura de la máquina y con eso se arma el libro de venta. Si el servicio fiscal no está conectado, el cierre sale por la POS80.",
    doesNot: "No cierra la sesión de caja: la caja sigue trabajando. Si el libro no se puede escribir, el cierre queda con el libro pendiente y se avisa, porque el papel ya salió.",
    warning:
      "La impresión no se puede deshacer. Si el Z del día ya salió en otra caja de la farmacia, no lo saques de nuevo.",
    confirm: "Sí, sacar el reporte Z",
  },
  register: {
    title: "¿Sacar el libro de venta?",
    subtitle: "Está seguro de que quiere sacar el libro de venta.",
    does: "Registra el cierre en el libro de venta sin imprimir nada. Sirve para dos casos: cargar un Z que ya salió en papel y no llegó a registrarse, y reparar un cierre cuyo libro quedó pendiente.",
    doesNot:
      "El papel del Z sale sólo con el botón «Reporte Z», que además registra solo. Esta pantalla no imprime nada.",
    warning:
      "Un segundo registro del mismo cierre no crea otro: devuelve el que existe y reconstruye su libro si falta.",
    confirm: "Sí, sacar el libro de venta",
  },
};

/**
 * Los tres textos que cambian cuando el cierre NO saca papel (`simple`, `digital`).
 *
 * `COPY.print` describe un cierre que imprime y guarda la lectura de la máquina. En
 * esos dos modos no hay papel, no hay lectura de máquina y no hay impresión que
 * deshacer, pero este modal se abre en cada cierre igual: la copia de arriba le
 * contaba al operador un papel que nunca salió (S1, S9). Se reemplazan solo `does`,
 * `doesNot` y `warning`; el resto del modal dice lo mismo en los dos casos.
 */
const COPY_SIN_PAPEL: { does: string; doesNot: string; warning: string } = {
  does: "El reporte Z se registra con los datos que el sistema ya tiene: no se imprime nada y no se toca la máquina fiscal. Con esa información se arma el libro de venta.",
  doesNot:
    "No cierra la sesión de caja: la caja sigue trabajando. Si el libro no se puede escribir, el cierre queda con el libro pendiente y se avisa.",
  warning:
    "Este cierre no imprime: no hay papel que se pueda deshacer. Si el Z del día ya salió en otra caja de la farmacia, no lo saques de nuevo.",
};

export default function ZReportConfirmDialog({
  mode,
  onCancel,
  onConfirm,
  onChooseRegister,
  imprime = true,
}: ZReportConfirmDialogProps) {
  // En los modos que no imprimen, los tres textos del cierre describen otra cosa:
  // no hay papel, no hay lectura de máquina y no hay impresión que deshacer. Solo
  // se reemplazan esos tres; el título, el subtítulo, el botón de confirmar y todo
  // el camino de `register` quedan igual.
  const copy = mode === "print" && !imprime ? { ...COPY[mode], ...COPY_SIN_PAPEL } : COPY[mode];
  // La salida de reparación viene decidida: se ofrece en este modal y en el
  // aviso del día con la misma regla, para que no se desincronicen.
  const exit = zRepairExit(mode, onChooseRegister, imprime);
  const Icon = mode === "print" ? HiOutlineDocumentReport : HiOutlineBookOpen;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] max-lg:overflow-x-hidden overflow-y-auto">
        <div className="p-6 flex flex-col gap-5">
          <div className="flex items-start gap-4">
            <div className="p-3 rounded-2xl bg-slate-900 text-white">
              <Icon size={28} />
            </div>
            <div>
              <h2 className="text-lg font-black text-slate-800 tracking-tight">{copy.title}</h2>
              <p className="text-xs font-bold text-slate-400 mt-1">{copy.subtitle}</p>
            </div>
          </div>

          <div className="bg-slate-50 border border-slate-100 rounded-2xl p-4 space-y-2">
            <p className="text-[11px] font-medium text-slate-600 leading-relaxed">{copy.does}</p>
            <p className="text-[11px] font-medium text-slate-400 leading-relaxed">{copy.doesNot}</p>
          </div>

          <div className="bg-amber-50 border border-amber-100 rounded-2xl p-4">
            <p className="text-[11px] font-medium text-amber-800/80 leading-relaxed">
              {copy.warning}
            </p>
          </div>

          {/* Salida secundaria al camino de reparacion. Va separada de los dos
              botones de decision para que no compita con "sacar el reporte Z":
              el operador la busca solo cuando el papel ya salio. */}
          {exit && (
            <button
              type="button"
              onClick={exit.onChooseRegister}
              className="self-start text-left text-[11px] font-bold text-[#5b21b6] underline underline-offset-4 hover:text-[#4c1d95] transition-colors"
            >
              {exit.label}
            </button>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-1">
            <button
              type="button"
              onClick={onCancel}
              className="px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold text-sm transition-all shadow-lg"
            >
              No, cancelar
            </button>
            <button
              type="button"
              onClick={onConfirm}
              className={`px-6 py-3 rounded-xl font-bold text-sm transition-all text-white ${
                mode === "print"
                  ? "bg-[#1f2937] hover:brightness-125"
                  : "bg-[#5b21b6] hover:brightness-125"
              }`}
            >
              {copy.confirm}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
