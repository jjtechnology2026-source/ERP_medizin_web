"use client";

// Bandeja de pendientes del turno (S2, S11, S16, S17 / casos C1, E2, H4 de
// `odd/tasks/pos-offline-desktop.md` y §6.3 de
// `docs/planificacion-modo-offline-desktop.md`).
//
// Que muestra: las ventas que todavia no volvieron al backend, los conflictos que
// necesita resolver una persona y los incidentes de stock negativo del turno. Cada
// fila lleva id, monto, hora y estado, en el orden de la cola (FIFO).
//
// SALIDAS LEGALES (S16, S17): Completar, Sustituir producto y Anular con
// devolucion se muestran habilitadas o deshabilitadas con el motivo exacto de la
// matriz (`exitAvailability`). Un boton nunca queda mudo: si no se puede usar,
// explica por que; si se puede, llama a la ruta local del sidecar y refresca la
// cola. La anulacion siempre es nota de credito online: nunca se aplica en local.
//
// PERMISO (H4): un agente sin permiso de caja no abre la bandeja; solo un
// supervisor resuelve conflictos. Se cierra con `canOpenTray`.
//
// S9/G1: en web no monta nada.

import { useState } from "react";
import {
  HiOutlineClipboardList,
  HiOutlineExclamationCircle,
  HiOutlineLockClosed,
  HiOutlineX,
} from "react-icons/hi";

import { cn } from "@/modules/core/utils/ui";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { CAPABILITIES } from "../lib/platform.ts";
import { emitOffline } from "../lib/offline-events.ts";
import { describePending } from "../lib/offline-status.ts";
import {
  TRAY_COMPLETE_PATH,
  TRAY_REFUND_PATH,
  TRAY_SUBSTITUTE_PATH,
} from "../lib/gate.ts";
import { LEGAL_EXITS, canOpenTray, toPendingRows, type PendingRow } from "../lib/pending-items.ts";
import { exitAvailability } from "../lib/tray-exits.ts";
import OfflineLotCounts from "./OfflineLotCounts.tsx";
import OfflineZRecapture from "./OfflineZRecapture.tsx";
import { useOfflineStatus } from "./useOfflineStatus.ts";

export default function OfflinePendingPanel() {
  // S9/G1: en web no se monta nada, ni hooks ni efectos.
  if (!CAPABILITIES.offline) return null;

  return <OfflinePendingPanelActive />;
}

interface MensajeSalida {
  tipo: "ok" | "error";
  texto: string;
}

async function pedirSalida(
  url: string,
  data: unknown,
): Promise<{ ok: boolean; message: string }> {
  try {
    const respuesta = await fetch("/api/offline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, method: "POST", data }),
    });

    let cuerpo: unknown = null;

    try {
      cuerpo = await respuesta.json();
    } catch {
      cuerpo = null;
    }

    const registro =
      typeof cuerpo === "object" && cuerpo !== null
        ? (cuerpo as { success?: unknown; message?: unknown })
        : null;
    const mensaje =
      typeof registro?.message === "string" && registro.message.trim() !== ""
        ? registro.message
        : respuesta.status === 503
          ? "Esta operación necesita internet"
          : "No se pudo completar la operación";

    if (respuesta.ok && registro?.success === true) {
      return { ok: true, message: mensaje };
    }

    return { ok: false, message: mensaje };
  } catch {
    return { ok: false, message: "No se pudo contactar la terminal local" };
  }
}

function OfflinePendingPanelActive() {
  const status = useOfflineStatus();
  const permits = useAuthStore((state) => state.profile?.permits);
  const [abierta, setAbierta] = useState(false);
  const [salidaActiva, setSalidaActiva] = useState<string | null>(null);
  const [mensaje, setMensaje] = useState<MensajeSalida | null>(null);
  const [pin, setPin] = useState("");
  const [sustituirOrden, setSustituirOrden] = useState<string | null>(null);
  const [origenLinea, setOrigenLinea] = useState("");
  const [destinoProducto, setDestinoProducto] = useState("");
  const [destinoLote, setDestinoLote] = useState("");
  const [destinoQty, setDestinoQty] = useState("1");

  if (status === null) return null;

  const puedeAbrir = canOpenTray(permits);
  const pendientes = status.counts.pending;
  const filas = toPendingRows(status.items);
  const online = !status.offline;

  const ejecutarSalida = async (clave: string, url: string, data: unknown) => {
    setSalidaActiva(clave);
    setMensaje(null);

    // S18: las salidas legales son acciones sensibles y exigen el PIN del agente.
    // La respuesta del sidecar (requerido, incorrecto con intentos restantes,
    // bloqueado con minutos, o sin verificador) se muestra tal cual llega.
    const cuerpo =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? { ...(data as Record<string, unknown>), pin }
        : { pin };

    const resultado = await pedirSalida(url, cuerpo);

    setSalidaActiva(null);
    setMensaje({ tipo: resultado.ok ? "ok" : "error", texto: resultado.message });

    if (resultado.ok) {
      // La accion ya escribio en la cola local: el hook relee el snapshot.
      emitOffline({ type: "tray-refresh" });
    }
  };

  const abrirSustitucion = (fila: PendingRow) => {
    if (sustituirOrden === fila.orderId) {
      setSustituirOrden(null);
      return;
    }

    setSustituirOrden(fila.orderId);
    const primera = fila.lines[0];
    setOrigenLinea(primera === undefined ? "" : JSON.stringify([primera.productId, primera.lote]));
    setDestinoProducto("");
    setDestinoLote("");
    setDestinoQty("1");
  };

  const aplicarSustitucion = async (fila: PendingRow) => {
    const qty = Number(destinoQty);

    if (!Number.isInteger(qty) || qty <= 0) {
      setMensaje({ tipo: "error", texto: "La cantidad tiene que ser un entero positivo" });
      return;
    }

    if (origenLinea === "" || destinoProducto.trim() === "") {
      setMensaje({
        tipo: "error",
        texto: "Elegí la línea a reemplazar y el producto de reemplazo",
      });
      return;
    }

    let origen: [string, string];

    try {
      const parsed: unknown = JSON.parse(origenLinea);
      origen = Array.isArray(parsed) ? [String(parsed[0] ?? ""), String(parsed[1] ?? "")] : ["", ""];
    } catch {
      setMensaje({ tipo: "error", texto: "La línea seleccionada no es válida" });
      return;
    }

    await ejecutarSalida(`${fila.orderId}:sustituir`, TRAY_SUBSTITUTE_PATH, {
      orderId: fila.orderId,
      from: { productId: origen[0], lote: origen[1] },
      to: { productId: destinoProducto.trim(), lote: destinoLote.trim(), qty },
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setAbierta(true)}
        disabled={!puedeAbrir}
        title={
          puedeAbrir
            ? "Bandeja de pendientes del turno"
            : "Solo un supervisor puede abrir la bandeja de pendientes"
        }
        className={cn(
          "flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors",
          puedeAbrir
            ? "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900"
            : "cursor-not-allowed border-slate-100 bg-slate-50 text-slate-300",
        )}
      >
        {puedeAbrir ? (
          <HiOutlineClipboardList size={14} aria-hidden="true" />
        ) : (
          <HiOutlineLockClosed size={14} aria-hidden="true" />
        )}
        {describePending(status.counts)}
        {status.counts.conflicts > 0 && (
          <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[9px] font-black text-rose-700">
            {status.counts.conflicts}
          </span>
        )}
      </button>

      {abierta && (
        <div
          className="fixed inset-0 z-[160] flex justify-end bg-slate-900/30 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="offline-bandeja-titulo"
        >
          <div className="animate-in fade-in slide-in-from-right-4 flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
              <div>
                <h2 id="offline-bandeja-titulo" className="text-sm font-black text-slate-800">
                  Pendientes del turno
                </h2>
                <p className="mt-0.5 text-[11px] font-medium text-slate-400">
                  {describePending(status.counts)} de sincronizar
                  {status.counts.conflicts > 0
                    ? ` · ${status.counts.conflicts} en conflicto`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAbierta(false)}
                aria-label="Cerrar bandeja"
                className="rounded-xl p-1.5 text-slate-300 transition-colors hover:bg-slate-50 hover:text-slate-500"
              >
                <HiOutlineX size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4">
              <label className="mb-3 block text-[10px] font-bold text-slate-500">
                PIN del agente para autorizar salidas
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={pin}
                  onChange={(event) => setPin(event.target.value)}
                  placeholder="PIN de 4 a 12 dígitos"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
                />
              </label>
              {mensaje !== null && (
                <div
                  role={mensaje.tipo === "error" ? "alert" : "status"}
                  className={cn(
                    "mb-3 rounded-2xl border px-3 py-2.5 text-[11px] font-bold leading-relaxed",
                    mensaje.tipo === "error"
                      ? "border-rose-200 bg-rose-50 text-rose-800"
                      : "border-emerald-200 bg-emerald-50 text-emerald-800",
                  )}
                >
                  {mensaje.texto}
                </div>
              )}

              {filas.length === 0 ? (
                <p className="rounded-2xl border border-slate-100 bg-slate-50/70 px-4 py-6 text-center text-xs font-bold text-slate-400">
                  No hay ventas esperando sincronizarse en esta terminal.
                </p>
              ) : (
                <ul className="space-y-2">
                  {filas.map((fila) => {
                    const esConflicto =
                      fila.orderStatus === "conflict" || fila.orderStatus === "rejected";
                    const matriz = exitAvailability(
                      {
                        status: fila.orderStatus,
                        fiscalNumeroControl: fila.fiscalNumeroControl,
                        fiscalSerie: fila.fiscalSerie,
                        refundRequested: fila.refundRequested,
                      },
                      { online },
                    );

                    return (
                      <li
                        key={fila.orderId}
                        className="rounded-2xl border border-slate-100 bg-white px-3 py-2.5 shadow-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="truncate font-mono text-[10px] font-bold text-slate-500"
                            title={fila.orderId}
                          >
                            {fila.orderId}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-2 py-0.5 text-[9px] font-black uppercase tracking-wider",
                              fila.state === "conflict"
                                ? "bg-rose-50 text-rose-700"
                                : "bg-sky-50 text-sky-700",
                            )}
                          >
                            {fila.stateLabel}
                          </span>
                        </div>
                        <div className="mt-1 flex items-baseline justify-between gap-2">
                          <span className="text-sm font-black tabular-nums text-slate-800">
                            {fila.amount}
                          </span>
                          <span className="text-[10px] font-bold tabular-nums text-slate-400">
                            {fila.time}
                          </span>
                        </div>

                        {esConflicto && (
                          <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                            <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                              Salidas legales
                            </p>
                            {LEGAL_EXITS.map((salida) => {
                              const disp = matriz[salida.id];
                              const clave = `${fila.orderId}:${salida.id}`;
                              const ocupada = salidaActiva === clave;
                              const habilitada = disp.enabled && !ocupada;

                              const onClick = () => {
                                if (!disp.enabled || ocupada) return;

                                if (salida.id === "completar") {
                                  void ejecutarSalida(clave, TRAY_COMPLETE_PATH, {
                                    orderId: fila.orderId,
                                  });
                                  return;
                                }

                                if (salida.id === "sustituir") {
                                  abrirSustitucion(fila);
                                  return;
                                }

                                void ejecutarSalida(clave, TRAY_REFUND_PATH, {
                                  orderId: fila.orderId,
                                });
                              };

                              return (
                                <div key={salida.id}>
                                  <button
                                    type="button"
                                    disabled={!habilitada}
                                    aria-disabled={!habilitada ? true : undefined}
                                    title={disp.reason}
                                    onClick={onClick}
                                    className={cn(
                                      "flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left text-[11px] font-black transition-colors",
                                      habilitada
                                        ? "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                                        : "cursor-not-allowed border-slate-100 bg-slate-50 text-slate-400",
                                    )}
                                  >
                                    {salida.label}
                                    {!disp.enabled && (
                                      <HiOutlineLockClosed size={13} aria-hidden="true" />
                                    )}
                                  </button>
                                  <p className="mt-1 px-1 text-[10px] font-medium leading-relaxed text-slate-400">
                                    {disp.reason}
                                  </p>

                                  {salida.id === "sustituir" &&
                                    sustituirOrden === fila.orderId &&
                                    disp.enabled && (
                                      <div className="mt-2 space-y-2 rounded-xl border border-slate-100 bg-slate-50/70 p-2.5">
                                        <label className="block text-[10px] font-bold text-slate-500">
                                          Línea a reemplazar
                                          <select
                                            value={origenLinea}
                                            onChange={(event) => setOrigenLinea(event.target.value)}
                                            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
                                          >
                                            {fila.lines.length === 0 && (
                                              <option value="">Sin líneas locales</option>
                                            )}
                                            {fila.lines.map((linea) => {
                                              const valor = JSON.stringify([linea.productId, linea.lote]);
                                              return (
                                                <option key={valor} value={valor}>
                                                  {linea.productId} · lote {linea.lote || "-"} ·{" "}
                                                  {linea.qty} u
                                                </option>
                                              );
                                            })}
                                          </select>
                                        </label>
                                        <div className="grid grid-cols-2 gap-2">
                                          <label className="block text-[10px] font-bold text-slate-500">
                                            Producto de reemplazo
                                            <input
                                              type="text"
                                              value={destinoProducto}
                                              onChange={(event) =>
                                                setDestinoProducto(event.target.value)
                                              }
                                              placeholder="ID del catálogo local"
                                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
                                            />
                                          </label>
                                          <label className="block text-[10px] font-bold text-slate-500">
                                            Lote
                                            <input
                                              type="text"
                                              value={destinoLote}
                                              onChange={(event) => setDestinoLote(event.target.value)}
                                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
                                            />
                                          </label>
                                        </div>
                                        <div className="flex items-end gap-2">
                                          <label className="block w-24 text-[10px] font-bold text-slate-500">
                                            Cantidad
                                            <input
                                              type="number"
                                              min={1}
                                              step={1}
                                              value={destinoQty}
                                              onChange={(event) => setDestinoQty(event.target.value)}
                                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700"
                                            />
                                          </label>
                                          <button
                                            type="button"
                                            disabled={salidaActiva === `${fila.orderId}:sustituir`}
                                            onClick={() => void aplicarSustitucion(fila)}
                                            className="ml-auto rounded-lg bg-slate-900 px-3 py-2 text-[11px] font-black text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300"
                                          >
                                            Aplicar sustitución
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {/* S11/E2: el negativo auditado no se esconde, se cuenta antes del cierre. */}
              {(status.uncountedLots?.length ?? 0) > 0 && (
                <div className="mt-4">
                  <OfflineLotCounts lots={status.uncountedLots ?? []} />
                </div>
              )}
              {status.counts.incidents > 0 && (
                <div className="mt-4 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2.5">
                  <HiOutlineExclamationCircle
                    size={16}
                    className="mt-0.5 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                  <p className="text-[11px] font-bold leading-relaxed text-amber-800">
                    {status.counts.incidents}{" "}
                    {status.counts.incidents === 1 ? "venta se aplicó" : "ventas se aplicaron"} con
                    stock negativo en el servidor. El lote se cuenta antes de cerrar la caja.
                  </p>
                </div>
              )}

              {/* E5: el ERP cambió precios o stock mientras la caja estaba offline.
                  Las ventas ya cobradas no se tocan: la diferencia quedó auditada. */}
              {(status.counts.catalogChanges ?? 0) > 0 && (
                <div className="mt-4 flex items-start gap-2 rounded-2xl border border-sky-200 bg-sky-50 px-3 py-2.5">
                  <HiOutlineExclamationCircle
                    size={16}
                    className="mt-0.5 shrink-0 text-sky-600"
                    aria-hidden="true"
                  />
                  <p className="text-[11px] font-bold leading-relaxed text-sky-900">
                    El ERP cambió {status.counts.catalogChanges}{" "}
                    {status.counts.catalogChanges === 1 ? "precio o stock" : "precios o stock"} de
                    productos mientras la caja estaba sin conexión. La diferencia quedó auditada;
                    las ventas ya cobradas no se tocaron.
                  </p>
                </div>
              )}

              {/* C10: recaptura del Z físico perdido desde la lectura de la máquina. */}
              <div className="mt-4">
                <OfflineZRecapture />
              </div>
            </div>

            <p className="border-t border-slate-100 px-5 py-3 text-[10px] font-medium leading-relaxed text-slate-400">
              Se actualiza con la cola local de esta terminal. Nada se pierde si se cierra la
              aplicación: el turno sigue guardado acá.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
