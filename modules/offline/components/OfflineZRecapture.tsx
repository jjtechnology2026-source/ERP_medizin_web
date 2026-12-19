"use client";

// Recaptura de un Z fisico perdido (caso C10 de `odd/tasks/pos-offline-desktop.md`).
//
// Cuando el reporte Z impreso se pierde (papel extraviado, corte de la maquina),
// la caja tiene la lectura de la maquina y la puede recapturar sin internet. La
// accion entra a la misma cola `z.report` que T27 (idempotente por turno, fecha,
// origen y numero) y el sidecar audita quien la hizo y por que.
//
// La UI solo junta los datos de la lectura: la validacion, la cola y la auditoria
// las hace la ruta local `/offline/z/recapture`.
//
// S9/G1: en la web no monta nada.

import { useState } from "react";
import { HiOutlineDocumentAdd, HiOutlineExclamationCircle } from "react-icons/hi";

import { CAPABILITIES } from "../lib/platform.ts";
import { Z_RECAPTURE_PATH } from "../lib/gate.ts";
import { emitOffline } from "../lib/offline-events.ts";

export default function OfflineZRecapture() {
  // S9/G1: en web no se monta nada, ni se evalua estado.
  if (!CAPABILITIES.offline) return null;

  return <OfflineZRecaptureActive />;
}

interface RecapturaResultado {
  tipo: "ok" | "error";
  texto: string;
}

function OfflineZRecaptureActive() {
  const [abierta, setAbierta] = useState(false);
  const [fecha, setFecha] = useState("");
  const [numeroZ, setNumeroZ] = useState("");
  const [serial, setSerial] = useState("");
  const [totalVes, setTotalVes] = useState("");
  const [ultimoDocumento, setUltimoDocumento] = useState("");
  const [motivo, setMotivo] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [resultado, setResultado] = useState<RecapturaResultado | null>(null);

  const recapturar = async () => {
    setResultado(null);

    const numero = Number(numeroZ);
    const total = Number(totalVes);
    const ultimo = ultimoDocumento.trim() === "" ? null : Number(ultimoDocumento);

    if (!Number.isInteger(numero) || numero <= 0) {
      setResultado({ tipo: "error", texto: "El número de Z tiene que ser un entero positivo." });
      return;
    }

    if (fecha.trim() === "" || serial.trim() === "") {
      setResultado({
        tipo: "error",
        texto: "La recaptura necesita la fecha fiscal y el serial de la máquina.",
      });
      return;
    }

    if (!Number.isFinite(total) || total < 0) {
      setResultado({ tipo: "error", texto: "El total de la lectura tiene que ser un número válido." });
      return;
    }

    if (motivo.trim() === "") {
      setResultado({
        tipo: "error",
        texto: "Indicá el motivo de la recaptura: queda auditado quién la hizo y por qué.",
      });
      return;
    }

    setEnviando(true);

    try {
      const respuesta = await fetch("/api/offline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: Z_RECAPTURE_PATH,
          method: "POST",
          data: {
            fiscal_date: fecha.trim(),
            z_number: numero,
            fiscal_serial: serial.trim(),
            motivo: motivo.trim(),
            maquina: {
              serial_maquina: serial.trim(),
              z_report: {
                numero,
                total_ves: total,
                ...(ultimo !== null && Number.isFinite(ultimo)
                  ? { ultimo_documento: ultimo }
                  : {}),
              },
            },
          },
        }),
      });

      const cuerpo: unknown = await respuesta.json().catch(() => null);
      const registro =
        typeof cuerpo === "object" && cuerpo !== null
          ? (cuerpo as { success?: unknown; message?: unknown })
          : null;
      const ok = respuesta.ok && registro?.success === true;

      setResultado({
        tipo: ok ? "ok" : "error",
        texto:
          typeof registro?.message === "string" && registro.message.trim() !== ""
            ? registro.message
            : ok
              ? "Z recapturado y encolado para sincronizar"
              : "No se pudo recapturar el Z",
      });

      if (ok) {
        // La cola local cambio: la bandeja y el cierre releen el snapshot.
        emitOffline({ type: "tray-refresh" });
        setMotivo("");
      }
    } catch {
      setResultado({ tipo: "error", texto: "No se pudo contactar la terminal local" });
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="rounded-2xl border border-slate-100 bg-slate-50/70 px-3 py-2.5">
      <button
        type="button"
        onClick={() => setAbierta((previa) => !previa)}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-slate-500">
          <HiOutlineDocumentAdd size={14} aria-hidden="true" />
          Recapturar Z desde la máquina
        </span>
        <span className="text-[10px] font-bold text-slate-400">{abierta ? "Cerrar" : "Abrir"}</span>
      </button>

      {abierta && (
        <div className="mt-2 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-[10px] font-bold text-slate-500">
              Fecha fiscal
              <input
                type="date"
                value={fecha}
                onChange={(event) => setFecha(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
              />
            </label>
            <label className="block text-[10px] font-bold text-slate-500">
              Número de Z
              <input
                type="number"
                min={1}
                step={1}
                value={numeroZ}
                onChange={(event) => setNumeroZ(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
              />
            </label>
            <label className="block text-[10px] font-bold text-slate-500">
              Serial de la máquina
              <input
                type="text"
                value={serial}
                onChange={(event) => setSerial(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
              />
            </label>
            <label className="block text-[10px] font-bold text-slate-500">
              Total VES de la lectura
              <input
                type="number"
                min={0}
                step="0.01"
                value={totalVes}
                onChange={(event) => setTotalVes(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
              />
            </label>
            <label className="col-span-2 block text-[10px] font-bold text-slate-500">
              Último documento
              <input
                type="number"
                min={0}
                step={1}
                value={ultimoDocumento}
                onChange={(event) => setUltimoDocumento(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
              />
            </label>
          </div>

          <label className="block text-[10px] font-bold text-slate-500">
            Motivo de la recaptura (queda auditado)
            <input
              type="text"
              value={motivo}
              onChange={(event) => setMotivo(event.target.value)}
              placeholder="Z físico extraviado, recapturado desde la lectura de la máquina"
              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
            />
          </label>

          <button
            type="button"
            disabled={enviando}
            onClick={() => void recapturar()}
            className="rounded-lg bg-slate-900 px-3 py-2 text-[11px] font-black text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {enviando ? "Encolando..." : "Recapturar y encolar el Z"}
          </button>

          {resultado !== null && (
            <div
              role={resultado.tipo === "error" ? "alert" : "status"}
              className={
                resultado.tipo === "error"
                  ? "flex items-start gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-2 text-[10px] font-bold text-rose-800"
                  : "rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-[10px] font-bold text-emerald-800"
              }
            >
              {resultado.tipo === "error" && (
                <HiOutlineExclamationCircle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              )}
              {resultado.texto}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
