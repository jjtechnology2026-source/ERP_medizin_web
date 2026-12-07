"use client";
import {
  HiOutlineExclamationCircle,
  HiOutlineShieldExclamation,
} from "react-icons/hi";
import type { ZReportMode } from "@/modules/cash-register/components/ZReportDialog";
import type { ZReportDayGuardResult } from "@/modules/cash-register/lib/z-report-day-guard";
import { zRepairExit } from "@/modules/cash-register/lib/z-report-repair-exit";

/**
 * Aviso previo al reporte Z: "ya se emitio un Z hoy en esta maquina fiscal".
 *
 * No bloquea por si solo: muestra la evidencia del Z que ya existe y deja
 * continuar solo con una confirmacion explicita, porque la impresion fisica no
 * se puede deshacer. Tambien cubre el caso "no se pudo verificar".
 */
interface ZReportDayWarningDialogProps {
  result: ZReportDayGuardResult;
  mode: ZReportMode;
  onCancel: () => void;
  onConfirm: () => void;
  /**
   * Salida "registrar solo el libro de ventas". El aviso tiene que ofrecerla:
   * cuando ya hay un Z hoy o el listado no respondio, cargar solo el libro es
   * la operacion que evita un segundo papel.
   */
  onChooseRegister?: () => void;
  /**
   * Si el cierre de esta farmacia saca papel. `false` en `simple` y `digital`,
   * donde no se imprime nada: ahí no puede decirse que el Z ya salió impreso ni
   * que reintentar vuelve a imprimir. Por defecto `true`.
   */
  imprime?: boolean;
}

/**
 * Por qué el día ya está cerrado, con el texto que corresponde a este cierre.
 *
 * Las dos ramas que nombran un papel (el serial de la máquina y el Z que salió por
 * la POS80) solo son ciertas en un modo que imprime. En `simple` y `digital` el Z
 * del día se registró con los datos del sistema y nunca hubo papel: decirle al
 * operador que «salió por esta misma máquina fiscal» o «salió por la POS80» es
 * describir un hecho que no ocurrió, en el aviso que justamente tiene que hacerle
 * entender qué pasó (S1, S9).
 */
function matchReason(result: ZReportDayGuardResult, imprime: boolean): string | null {
  if (result.matchedBy === "serial") {
    return imprime
      ? "El Z que ya existe hoy salió por esta misma máquina fiscal."
      : "El Z que ya existe hoy se registró desde esta misma caja.";
  }
  if (result.matchedBy === "fallback") {
    return imprime
      ? "El Z del día salió por la POS80 porque la máquina fiscal no respondió: el día ya quedó cerrado."
      : "El Z del día se registró sin papel, con los datos del sistema: el día ya quedó cerrado.";
  }
  if (result.matchedBy === "pharmacy") {
    return imprime
      ? "No se pudo identificar esta máquina fiscal, así que se comparó contra todos los reportes Z del día de la farmacia."
      : "No se pudo identificar esta caja, así que se comparó contra todos los reportes Z del día de la farmacia.";
  }
  return null;
}

export default function ZReportDayWarningDialog({
  result,
  mode,
  onCancel,
  onConfirm,
  onChooseRegister,
  imprime = true,
}: ZReportDayWarningDialogProps) {
  // La salida "solo registrar el libro" viene decidida y se ofrece tambien
  // aca: el aviso "ya hay un Z hoy" es justo el caso donde hace falta.
  const exit = zRepairExit(mode, onChooseRegister, imprime);
  const unverified = result.status === "unverified";
  // El dia esta en el libro pero esta caja no imprimio: acusar "ya se emitio un
  // Z" es falso, y el operador tiene que poder decidir con el dato real.
  const bookOnly = !unverified && result.bookOnly;
  const reason = matchReason(result, imprime);
  const nextAction = mode === "print" ? "emitir el segundo Z" : "registrar otro Z";

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] max-lg:overflow-x-hidden overflow-y-auto">
        <div className="p-6 flex flex-col gap-5">
          <div className="flex items-start gap-4">
            <div
              className={`p-3 rounded-2xl ${
                unverified
                  ? "bg-amber-50 text-amber-500"
                  : bookOnly
                    ? "bg-slate-100 text-slate-700"
                    : "bg-red-50 text-red-500"
              }`}
            >
              {unverified || bookOnly ? (
                <HiOutlineExclamationCircle size={28} />
              ) : (
                <HiOutlineShieldExclamation size={28} />
              )}
            </div>
            <div>
              <h2 className="text-lg font-black text-slate-800 tracking-tight">
                {unverified
                  ? "No se pudo verificar si ya hay un Z hoy"
                  : bookOnly
                    ? "El libro del día ya está cargado"
                    : "Ya se emitió un reporte Z hoy"}
              </h2>
              <p className="text-xs font-bold text-slate-400 mt-1">
                {unverified
                  ? "Seguí solo si sabés que el día no está cerrado."
                  : bookOnly
                    ? "¿Está seguro de que quiere sacar el reporte Z?"
                    : `Estás por ${nextAction} en esta caja.`}
              </p>
            </div>
          </div>

          {unverified ? (
            <div className="bg-amber-50 border border-amber-100 rounded-2xl p-4">
              <p className="text-[11px] font-medium text-amber-800/80 leading-relaxed">
                {result.note}
              </p>
            </div>
          ) : (
            <>
              <div className="bg-slate-50 border border-slate-100 rounded-2xl p-4 space-y-2">
                {result.machineSerial && result.scope === "serial" && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                      Máquina fiscal
                    </span>
                    <span className="text-sm font-bold text-slate-800 font-mono">
                      {result.machineSerial}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                    Fecha fiscal
                  </span>
                  <span className="text-sm font-bold text-slate-800">
                    {result.match?.fiscalDate || "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                    Z ya registrado
                  </span>
                  <span
                    className={`text-sm font-black ${bookOnly ? "text-slate-800" : "text-red-600"}`}
                  >
                    {result.match?.zNumber ? `#${result.match.zNumber}` : "sin número informado"}
                  </span>
                </div>
                {result.todayCount > 1 && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                      Z del día
                    </span>
                    <span className="text-sm font-bold text-slate-800">
                      {result.todayCount} reportes
                    </span>
                  </div>
                )}
              </div>

              {reason && !bookOnly && (
                <p className="text-[11px] font-medium text-slate-500 leading-relaxed">{reason}</p>
              )}

              <div
                className={`rounded-2xl p-4 border ${
                  bookOnly ? "bg-slate-50 border-slate-100" : "bg-red-50 border-red-100"
                }`}
              >
                <p
                  className={`text-xs font-black uppercase tracking-wider ${
                    bookOnly ? "text-slate-700" : "text-red-600"
                  }`}
                >
                  {bookOnly ? "Cierre del día ya cargado" : "Segundo Z del mismo día"}
                </p>
                <p className="text-[11px] font-medium text-slate-600/80 leading-relaxed mt-1">
                  {bookOnly
                    ? "En esta caja no se imprimió ningún Z hoy. Si el Z del día ya salió en otra caja de la farmacia, no lo saques otra vez: quedaría un segundo cierre del mismo día. Si solo cargaste el libro, este es el primer Z del día."
                    : "Emitir un Z repetido duplica el cierre y descuadra el libro de ventas. Continuá solo si el Z anterior fue anulado o si soporte lo indicó."}
                </p>
              </div>
            </>
          )}

          {/* La salida que evita el segundo papel no puede faltar en el aviso:
              "ya hay un Z hoy" es el caso donde registrar solo el libro hace
              falta de verdad. */}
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
              className={`px-6 py-3 rounded-xl font-bold text-sm transition-all ${
                unverified
                  ? "bg-amber-500 hover:bg-amber-600 text-white"
                  : bookOnly
                    ? "bg-[#1f2937] hover:brightness-125 text-white"
                    : "bg-red-50 hover:bg-red-100 text-red-700 border border-red-200"
              }`}
            >
              {unverified
                ? "Continuar igual"
                : bookOnly
                  ? "Sí, sacar el reporte Z"
                  : `Sí, ${nextAction}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
