"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import fiscalPrinterClient, { type FiscalSerialPort, setFiscalBrand } from "@/modules/cash-register/api/fiscal-printer-client";
import { useChatToast } from "@/modules/core/providers/ChatToastProvider";
import FiscalDiagnosticDialog from "@/modules/settings/components/FiscalDiagnosticDialog";
import type { ZReportMode } from "@/modules/cash-register/components/ZReportDialog";

// Los diálogos del Z (y el cliente fiscal que arrastran: servicio de Z, fallback y
// detector de canal) se montan sólo cuando el operador pide un reporte, pero sus
// imports estáticos los metían en el arranque de /configuraciones: es la ruta más
// pesada del ERP (454 KB gzip) y esta pantalla se abre a configurar la impresora,
// no a imprimir. Mismo patrón que los diálogos de la caja: `next/dynamic` con
// `ssr:false` sobre un componente y montaje condicional.
const ZReportDialog = dynamic(() => import("@/modules/cash-register/components/ZReportDialog"), {
  ssr: false,
});
const ZReportDayWarningDialog = dynamic(
  () => import("@/modules/cash-register/components/ZReportDayWarningDialog"),
  { ssr: false },
);
const ZReportConfirmDialog = dynamic(
  () => import("@/modules/cash-register/components/ZReportConfirmDialog"),
  { ssr: false },
);
const ZReportHistoryDialog = dynamic(
  () => import("@/modules/cash-register/components/ZReportHistoryDialog"),
  { ssr: false },
);
import { fiscalZReportService } from "@/modules/cash-register/api/fiscal-z-report.service";
import {
  caracasCalendarDate,
  readBookRegistration,
  readLastZPrint,
} from "@/modules/cash-register/lib/fiscal-fallback";
import {
  pickMachineSerial,
  resolveZReportDayGuard,
  usableMachineSerial,
  type ZReportDayGuardResult,
} from "@/modules/cash-register/lib/z-report-day-guard";
import { pairPrinter, isWebUsbSupported, prepairPrinter, printNoFiscalTicket } from "@/modules/cash-register/lib/pos80-print";
import { isPrinterPaired } from "@/modules/cash-register/lib/pos80-usb";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { useCashierWorkflowStore } from "@/modules/cash-register/store/cashier-workflow.store";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { buildSessionSummary } from "@/modules/cash-register/lib/z-report";
import { cierrePorModo } from "@/modules/cash-register/lib/z-report-mode";
import { resolveModoFacturacion } from "@/modules/auth/api/auth.services";
import { runXReportFallback } from "@/modules/cash-register/lib/fiscal-fallback-flow";
import {
  resolveSaleChannel,
  resolveTerminalChannel,
  type ServiceState,
} from "@/modules/cash-register/lib/channel-detect";

// Implementaciones fiscales reales cableadas al servicio (service_fiscal).
// El value es la marca que usa el cliente para enrutar a /bematech/* o a las
// rutas raiz (hka80). "PNP" se descarta: no tiene implementacion en el servicio.
const FISCAL_SUPPORT_DATA = [
  {
    id: "hka80",
    name: "The Factory HKA",
    status: "Soportado",
    description: "FISCAT HKA80 (protocolo HKA v8.5.0) via las rutas raiz del servicio fiscal.",
  },
  {
    id: "bematech",
    name: "Potencia de POS Venezuela",
    status: "Soportado",
    description: "Bematech MP-4200 FI / SX4200 (FW 01.00.22) via /bematech/*.",
  },
];

const FISCAL_PORT_STORAGE_KEY = "fiscal-serial-port";

// Reactivación del servicio fiscal (Specs S2/S4). Un navegador no puede lanzar
// procesos, así que el control es un ancla REAL a este protocolo: lo registra el
// instalador en HKCU y la tarea elevada arranca el servicio sin UAC. El click no
// demuestra nada por sí solo; lo que sigue es el sondeo que sí lo demuestra.
const FISCAL_RESTART_PROTOCOL = "medizin://fiscal/restart";
/** Espera entre lecturas de `/health` después del click. */
const REACTIVATE_POLL_MS = 3000;
/** Ventana de comprobación tras el click: ~6 lecturas en 18 s. */
const REACTIVATE_WINDOW_MS = 18_000;

// Puerto persistido en localStorage: sobrevive al refresh aunque el
// servicio fiscal no responda en ese momento. Sin valor guardado queda vacio
// (no "99", que en Windows se normaliza a COM99 y falla al guardar); un efecto
// lo completa con el primer puerto disponible/real.
function getStoredPort(): string {
  if (typeof window === "undefined") return "";
  return window.localStorage.getItem(FISCAL_PORT_STORAGE_KEY) ?? "";
}

function persistPort(serialPort: string) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(FISCAL_PORT_STORAGE_KEY, serialPort);
}

// Elige el puerto mas probable para la maquina fiscal: el marcado por el
// servicio (fiscal:true), luego uno USB real, evitando Bluetooth/virtuales.
function pickBestPort(ports: FiscalSerialPort[]): string {
  const nonBluetooth = ports.filter((p) => !/bluetooth/i.test(p.description ?? ""));
  const pool = nonBluetooth.length > 0 ? nonBluetooth : ports;
  return (
    pool.find((p) => p.fiscal)?.device ??
    pool.find((p) => p.interface === "usb")?.device ??
    pool[0]?.device ??
    ""
  );
}

/**
 * Tope de espera para el status de la impresora: el boton no puede quedarse
 * colgado si el servicio fiscal local esta lento o no responde.
 */
function withShortTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Una lectura de `/health` que no lanza: el fallo viaja en `error` para que el
 * clasificador del canal decida que prueba (una negativa de conexion no es lo
 * mismo que un timeout). Nunca rechaza, asi la misma lectura se puede reusar sin
 * dejar promesas rechazadas sueltas.
 */
interface FiscalHealthRead {
  health: { version?: unknown; status?: unknown } | null;
  error: unknown;
}

async function readFiscalHealth(): Promise<FiscalHealthRead> {
  try {
    const health = (await fiscalPrinterClient.getHealth()) as FiscalHealthRead["health"];
    return { health, error: null };
  } catch (error) {
    return { health: null, error };
  }
}

/**
 * Estado del canal de comprobante de ESTA terminal, para el control de
 * reactivacion (Specs S2/S4), junto con lo que se leyo de `/health`.
 *
 * Se clasifica con `resolveSaleChannel` y no con un `catch` propio: «no contesta»,
 * «contesto y no esta operativo» y «nadie atiende el puerto» ya tienen su regla en
 * `channel-detect.ts`, y una segunda copia de esa heuristica en la tarjeta
 * terminaria diciendo algo distinto de lo que dice la venta sobre la misma
 * terminal.
 *
 * La lectura se hace UNA vez por sondeo y se inyecta como seam, asi el punto de
 * estado y el control salen del mismo hecho. `probeMachine: false` porque aca
 * importa si el SERVICIO contesta: una impresora apagada no se arregla
 * reiniciando el servicio.
 */
async function classifyFiscalService(): Promise<{
  state: ServiceState | null;
  read: FiscalHealthRead;
}> {
  const lectura = readFiscalHealth();

  // El modo de facturacion lo declara la farmacia. Con POS 80 el servicio fiscal
  // no participa de sus ventas, asi que su estado no es un hecho del que dependa
  // el canal (`no_aplica`) y no hay nada que reactivar desde aca. El punto de
  // estado sigue leyendo `/health`, como antes de este cambio.
  const canalDeclarado = cierrePorModo(
    resolveModoFacturacion(useAuthStore.getState().profile),
  ).canalDeclarado;
  const read = await lectura;
  if (canalDeclarado === "pos80") return { state: "no_aplica", read };

  try {
    const decision = await resolveSaleChannel(
      {
        health: async () => {
          if (read.error) throw read.error;
          return read.health;
        },
        printerStatus: () => fiscalPrinterClient.getPrinterStatus(),
        pos80Paired: () => isPrinterPaired(),
      },
      // Una sola lectura por sondeo: la confirmacion con reintentos existe para no
      // sellar una venta, y aca el punto se refresca igual cada 15 s.
      { probeMachine: false, absenceAttempts: 1, timeoutMs: 2500 },
    );
    return { state: decision.service, read };
  } catch {
    // Sin clasificacion no se inventa un estado: el control no se muestra y el
    // proximo sondeo vuelve a intentar.
    return { state: null, read };
  }
}

export default function FiscalConfigCard() {
  const chatToast = useChatToast();
  // Cómo cierra el día ESTA farmacia: si hay papel y de dónde salen los montos del
  // libro. Es la misma pareja que usa el diálogo del Z (`resolveModoFacturacion` →
  // `cierrePorModo`), no una copia: la confirmación previa se abre en cada cierre,
  // también en `simple` y `digital`, y no puede prometer un papel que el modo no
  // saca (S1, S9).
  const perfil = useAuthStore((s) => s.profile);
  const cierreZ = cierrePorModo(resolveModoFacturacion(perfil));
  const [implementation, setImplementation] = useState<string>(() => {
    if (typeof window === "undefined") return "hka80";
    return window.localStorage.getItem("fiscal-implementation") ?? "hka80";
  });
  const [port, setPort] = useState<string>(getStoredPort);
  const [availablePorts, setAvailablePorts] = useState<FiscalSerialPort[]>([]);
  const [portStatus, setPortStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [reportXStatus, setReportXStatus] = useState<"idle" | "printing" | "done" | "error">("idle");
  const [pos80Status, setPos80Status] = useState<"idle" | "pairing" | "done" | "error">("idle");
  const [serviceInstalled, setServiceInstalled] = useState<boolean | null>(null);
  const [serviceVersion, setServiceVersion] = useState<string | null>(null);
  // Estado del canal de comprobante de esta terminal (`vivo` / `sin_respuesta` /
  // `ausente` / `no_aplica`). Es lo que decide si el control de reactivación se
  // ofrece: con el servicio vivo, ofrecerlo invita a un click que no hace nada.
  // `null` = todavía no se sabe.
  const [serviceState, setServiceState] = useState<ServiceState | null>(null);
  const [reactivating, setReactivating] = useState(false);
  const [showZReport, setShowZReport] = useState<ZReportMode | null>(null);
  // Confirmacion explicita antes de abrir el dialogo que dispara la operacion:
  // adentro ya no hay donde frenar.
  const [confirmZ, setConfirmZ] = useState<ZReportMode | null>(null);
  // Aviso "ya hay un Z hoy en esta maquina" + que operacion queria ejecutar
  // la persona cuando se topo con el aviso.
  const [zGuard, setZGuard] = useState<{ result: ZReportDayGuardResult; mode: ZReportMode } | null>(
    null,
  );
  const [zGuardBusy, setZGuardBusy] = useState<ZReportMode | null>(null);
  const [showZHistory, setShowZHistory] = useState(false);
  const [showDiagnostic, setShowDiagnostic] = useState(false);
  const [installStatus, setInstallStatus] = useState<"idle" | "installing" | "done" | "error">("idle");
  const [showManualInstall, setShowManualInstall] = useState(false);
  // Ref para el auto-guardado: evita reintentos repetidos en el mismo puerto
  // detectado y no pisa una seleccion manual reciente del operador.
  const lastAutoApplyRef = useRef<Record<string, number>>({});
  const manualOverrideRef = useRef(false);
  // Sondeo corto que sigue al click de reactivación (ver handleReactivateService).
  const reactivateTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // El dialogo del Z arranca solo al montarse (imprime o registra de una), asi
  // que la verificacion de "ya hay un Z hoy en esta maquina" tiene que correr
  // ANTES de abrirlo: adentro ya no hay donde frenar.
  const requestZReport = useCallback(async (target: ZReportMode) => {
    const profile = useAuthStore.getState().profile;
    const idPharmacy = profile?.pharmacyId || profile?.id_group || "";
    // Sin farmacia el alta falla igual: que lo explique el dialogo del Z.
    if (!idPharmacy) {
      setConfirmZ(target);
      return;
    }
    // Fecha fiscal = dia calendario de Caracas, igual que el Z de la POS80.
    const fiscalDate = caracasCalendarDate();
    const preferSerial = !(profile?.usesDigitalBilling ?? false);

    // Lo que ESTA terminal sabe del dia: si ya saco papel y si ya cargo el
    // libro. Sin esto, la fila que deja la carga del libro se leia como si el
    // Z ya se hubiera emitido y el operador recibia un aviso falso.
    const lastPrint = readLastZPrint(idPharmacy);
    const printedAt = lastPrint?.printedAt ? new Date(lastPrint.printedAt) : null;
    const evidence = {
      printedToday: printedAt ? caracasCalendarDate(printedAt) === fiscalDate : false,
      bookRegisteredToday: readBookRegistration(idPharmacy)?.fiscalDate === fiscalDate,
    };

    setZGuardBusy(target);
    try {
      const result = await resolveZReportDayGuard({
        pharmacyId: idPharmacy,
        fiscalDate,
        preferSerial,
        operation: target,
        evidence,
        readMachineSerial: async () => {
          let fromStatus: string | null = null;
          try {
            const status = await withShortTimeout(fiscalPrinterClient.getPrinterStatus(), 2500);
            fromStatus = pickMachineSerial([
              status?.fiscal_serial,
              status?.serial,
              status?.fiscalSerial,
              status?.response?.fiscal_serial,
              status?.response?.serial,
              status?.data?.fiscal_serial,
              status?.data?.serial,
            ]);
          } catch {
            fromStatus = null;
          }
          // Servicio local caido: queda el serial del ultimo Z impreso aca, pero
          // solo si es de una maquina real (usableMachineSerial descarta el
          // sintetico de un Z de POS80).
          return (
            fromStatus ?? usableMachineSerial(readLastZPrint(idPharmacy)?.fiscalSerial, idPharmacy)
          );
        },
        // Sin tope, un listado colgado dejaria el boton en "Verificando..."
        // para siempre: el corte cuenta como "no se pudo verificar".
        fetchToday: () =>
          withShortTimeout(
            fiscalZReportService.listZReportsByDate(idPharmacy, fiscalDate),
            8000,
          ),
      });

      if (result.status === "none") {
        setConfirmZ(target);
        return;
      }
      setZGuard({ result, mode: target });
    } finally {
      setZGuardBusy(null);
    }
  }, []);

  // Salida "registrar solo el libro de ventas", compartida por la confirmacion
  // del dia limpio y por el aviso del dia. Las dos tienen que volver a entrar
  // por requestZReport para que corra la guardia con `operation: "register"`:
  // abrir el dialogo directo se saltearia la verificacion "un solo Z por dia".
  // Cerrar los dos estados deja el modal de origen desmontado antes de que
  // arranque la guardia, asi que no hay ventana para un doble click.
  const chooseZRegister = useCallback(() => {
    setZGuard(null);
    setConfirmZ(null);
    void requestZReport("register");
  }, [requestZReport]);

  // Aplica lo ultimo que se leyo de la terminal. Es la unica salida de estado del
  // sondeo: el punto, la version y el control de reactivacion salen del mismo
  // hecho, asi no pueden decir cosas distintas.
  const aplicarServicioFiscal = useCallback(
    ({ read, state }: { read: FiscalHealthRead; state: ServiceState | null }) => {
      setServiceInstalled(read.error === null);
      setServiceVersion(read.health?.version ? String(read.health.version) : null);
      setServiceState(state);
    },
    [],
  );

  // El sondeo de siempre, cada 15 s (S2): de aca sale el punto de estado y, cuando
  // el servicio no esta vivo, el control para reactivarlo.
  useEffect(() => {
    const check = () => {
      classifyFiscalService()
        .then((probe) => aplicarServicioFiscal(probe))
        .catch(() => undefined);
    };

    check();
    const timer = setInterval(check, 15000);

    return () => clearInterval(timer);
  }, [aplicarServicioFiscal]);

  // Sondeo bajo demanda: lo usa la comprobacion que sigue al click de reactivacion.
  const probeFiscalService = useCallback(async (): Promise<ServiceState | null> => {
    const probe = await classifyFiscalService();
    aplicarServicioFiscal(probe);
    return probe.state;
  }, [aplicarServicioFiscal]);

  // Si la tarjeta se desmonta con la comprobación de la reactivación en curso, el
  // sondeo se corta: no queda un timer pidiendo `/health` a una pantalla cerrada.
  useEffect(
    () => () => {
      if (reactivateTimerRef.current) clearInterval(reactivateTimerRef.current);
    },
    [],
  );

  // Auto-guardado: cuando el servicio reporta una impresora fiscal (fiscal:true)
  // que difiere del puerto activo, se aplica sola (sin el boton Guardar).
  useEffect(() => {
    let disposed = false;

    const applyFiscalPort = async (fiscalDevice: string) => {
      const now = Date.now();
      const last = lastAutoApplyRef.current[fiscalDevice] ?? 0;
      // Throttle: como mucho un intento por puerto cada 30s.
      if (now - last < 30000) return;
      lastAutoApplyRef.current[fiscalDevice] = now;
      try {
        const res = await fiscalPrinterClient.setSerialPort(fiscalDevice);
        if (res?.serial_port) {
          setPort(res.serial_port);
          persistPort(res.serial_port);
          chatToast.show(`Impresora fiscal detectada en ${res.serial_port}. Configuración aplicada automáticamente.`);
        }
      } catch {
        // El servicio no confirmo el puerto (sin maquina o marca equivocada);
        // se deja el selector para eleccion manual sin molestar al operador.
      }
    };

    const sync = async () => {
      try {
        const [health, portsRes] = await Promise.all([
          fiscalPrinterClient.getHealth(),
          fiscalPrinterClient.listSerialPorts(),
        ]);
        const ports = portsRes?.ports ?? [];
        if (disposed) return;
        setAvailablePorts(ports);

        const activePort = health?.serial_port ? String(health.serial_port) : "";
        const fiscalDevice = ports.find((p) => p.fiscal)?.device;

        // Si hay impresora fiscal detectada y no coincide con la activa, y el
        // operador no acaba de guardar a mano, se aplica automaticamente.
        if (fiscalDevice && activePort && fiscalDevice !== activePort && !manualOverrideRef.current) {
          setPort(fiscalDevice);
          persistPort(fiscalDevice);
          void applyFiscalPort(fiscalDevice);
        }
      } catch {
        // Servicio no disponible; se mantiene la seleccion local.
      }
    };

    sync();
    const timer = setInterval(sync, 15000);

    return () => {
      disposed = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implementation]);

  // Mantiene el selector apuntando a un puerto real: si el valor guardado no
  // esta en la lista (p.ej. un "99" viejo o un COM desconectado), se elige el
  // mejor candidato (fiscal/USB, como COM9) para no enviar un puerto invalido.
  useEffect(() => {
    if (availablePorts.length === 0) return;
    if (availablePorts.some((p) => p.device === port)) return;
    const next = pickBestPort(availablePorts);
    if (next && next !== port) {
      setPort(next);
      persistPort(next);
    }
  }, [availablePorts, port]);

  const handleAction = (action: string) => {
    console.log(`Ejecutando acción: ${action}`);
  };

  // Cambia la marca activa del cliente fiscal (enruta a hka80 o /bematech/*).
  const handleImplementationChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const brand = e.target.value as "hka80" | "bematech";
    setImplementation(brand);
    setFiscalBrand(brand);
    // Nueva marca => se re-habilita el auto-guardado del puerto fiscal.
    manualOverrideRef.current = false;
  };

  // Instala o actualiza el servicio fiscal en la PC de la caja con un solo clic.
  // Si el servicio ya responde (/health), actua como "Actualizar servicio":
  // dispara el protocolo que fuerza la verificacion de actualizaciones
  // (update.ps1 -Restart) y arranca el servicio si hace falta.
  // Si el servicio no responde, actua como "Instalar servicio":
  // 1. Dispara el protocolo local medizin-fiscal://install (registrado por el
  //    instalador; ejecuta el launcher silencioso).
  // 2. Hace polling de /health y muestra el resultado en la card.
  // Plan B (primera vez en una maquina nueva): si el protocolo no esta
  // registrado, se ofrece descargar el instalador .cmd (una sola vez).
  const handleInstallService = () => {
    setInstallStatus("installing");
    setShowManualInstall(false);

    if (serviceInstalled) {
      chatToast.show("Buscando actualizaciones del servicio fiscal...");
      window.location.href = "medizin-fiscal://install";

      const startedAt = Date.now();
      const interval = setInterval(async () => {
        try {
          const health = await fiscalPrinterClient.getHealth();
          if (health?.status === "ok") {
            clearInterval(interval);
            setInstallStatus("done");
            chatToast.show("Verificación de actualizaciones completada.");
            setTimeout(() => setInstallStatus("idle"), 4000);
            return;
          }
        } catch {
          // el servicio se esta reiniciando por la actualizacion
        }
        if (Date.now() - startedAt > 30000) {
          clearInterval(interval);
          setInstallStatus("error");
          chatToast.show("El servicio fiscal no respondió tras la verificación.");
          setTimeout(() => setInstallStatus("idle"), 4000);
        }
      }, 3000);
      return;
    }

    window.location.href = "medizin-fiscal://install";

    const startedAt = Date.now();
    const interval = setInterval(async () => {
      try {
        const health = await fiscalPrinterClient.getHealth();
        if (health?.status === "ok") {
          clearInterval(interval);
          setInstallStatus("done");
          chatToast.show("Servicio fiscal instalado correctamente. ¡Listo para facturar!");
          setTimeout(() => setInstallStatus("idle"), 4000);
          return;
        }
      } catch {
        // aun instalando
      }
      if (Date.now() - startedAt > 15000) {
        clearInterval(interval);
        setInstallStatus("error");
        setShowManualInstall(true);
        chatToast.show("La instalación automática no se pudo iniciar. Use el instalador manual (una sola vez).");
      }
    }, 2000);
  };

  // Reactivación del servicio fiscal (Specs S2/S4).
  //
  // El click no lo resuelve esta página: el navegador abre el protocolo que
  // registra el instalador y la tarea elevada arranca el servicio. Por eso el
  // control es un ancla y no un `window.location`, así el navegador muestra su
  // propio aviso cuando el protocolo no está registrado.
  //
  // Y no se da por hecho: se vuelve a leer `/health` unas cuantas veces y el punto
  // de estado se actualiza con lo que realmente pasó. Si el servicio no volvió, se
  // dice qué revisar en vez de cantar un éxito que no ocurrió.
  const handleReactivateService = () => {
    if (reactivateTimerRef.current) clearInterval(reactivateTimerRef.current);
    setReactivating(true);
    chatToast.show(
      "Reactivando el servicio fiscal. Si Windows pregunta si permite ejecutar la tarea, aceptá.",
    );

    const startedAt = Date.now();
    const timer = setInterval(async () => {
      const state = await probeFiscalService();
      if (state === "vivo") {
        clearInterval(timer);
        reactivateTimerRef.current = null;
        setReactivating(false);
        chatToast.show("El servicio fiscal volvió a responder en esta terminal.");
        return;
      }
      if (Date.now() - startedAt < REACTIVATE_WINDOW_MS) return;
      clearInterval(timer);
      reactivateTimerRef.current = null;
      setReactivating(false);
      chatToast.show(
        "El servicio fiscal sigue sin responder. Dos causas posibles: el protocolo del instalador todavía no está registrado en esta PC (usá Instalar servicio, o el instalador manual, una vez), o Windows bloqueó el aviso de la tarea (permití la ejecución cuando lo pregunte).",
      );
    }, REACTIVATE_POLL_MS);
    reactivateTimerRef.current = timer;
  };

  const handleDownloadInstaller = () => {
    const origin = window.location.origin;
    // El .cmd solo baja y ejecuta el instalador del MISMO host donde esta el
    // usuario, asi que nunca puede quedar viejo. Las dos precauciones son por
    // fallas reales en cajas Windows:
    //  - TLS 1.2 explicito: PowerShell 5.1 con .NET viejo negocia TLS 1.0 y el
    //    servidor lo rechaza.
    //  - -UseBasicParsing: sin el motor de IE inicializado, Invoke-WebRequest
    //    falla con "Internet Explorer engine is not available" y no descarga nada.
    const cmd = `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; $u='${origin}/install-fiscal-service.ps1'; $p=Join-Path $env:TEMP 'install_fiscal_service.ps1'; Invoke-WebRequest $u -OutFile $p -UseBasicParsing; & $p"\r\npause\r\n`;
    const blob = new Blob([cmd], { type: "application/x-msdownload" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "instalar-servicio-fiscal.cmd";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    chatToast.show("Descargado. Haga doble clic en 'instalar-servicio-fiscal.cmd' (una sola vez) y luego siempre use el botón Instalar servicio.");
  };

  const handleSavePort = async () => {
    if (!port) {
      chatToast.show("Selecciona un puerto de la lista antes de guardar.");
      return;
    }
    setPortStatus("saving");
    manualOverrideRef.current = true;
    try {
      const res = await fiscalPrinterClient.setSerialPort(port);
      if (res?.serial_port) {
        setPort(res.serial_port);
        persistPort(res.serial_port);
      }
      setPortStatus("saved");
      chatToast.show(`Configuración fiscal guardada correctamente (puerto ${res.serial_port ?? port}).`);
      setTimeout(() => setPortStatus("idle"), 4000);
    } catch (e) {
      setPortStatus("error");
      chatToast.show(`Error al guardar la configuración fiscal: ${e instanceof Error ? e.message : "servicio no disponible"}`);
      setTimeout(() => setPortStatus("idle"), 4000);
    }
  };

  // Detecta la impresora fiscal (USB/COM) y aplica el puerto automaticamente.
  const handleDetectPort = async () => {
    setPortStatus("saving");
    try {
      const res = await fiscalPrinterClient.detectAndApplyPort();
      if (res?.serial_port) {
        setPort(res.serial_port);
        persistPort(res.serial_port);
      }
      setPortStatus("saved");
      const iface = res?.interface === "usb" ? "USB" : "Serial";
      chatToast.show(`Impresora fiscal detectada en ${res.serial_port} (${iface}) y configurada.`);
      setTimeout(() => setPortStatus("idle"), 4000);
    } catch (e) {
      setPortStatus("error");
      chatToast.show(`No se detectó impresora fiscal: ${e instanceof Error ? e.message : "servicio no disponible"}`);
      setTimeout(() => setPortStatus("idle"), 4000);
    }
  };

  const handleReportX = async () => {
    const perfilX = useAuthStore.getState().profile;
    const cierreX = cierrePorModo(resolveModoFacturacion(perfilX));
    if (!cierreX.imprime) {
      // Simple y digital no imprimen papel local: el reporte X no saca ticket
      // por la POS80 aunque el servicio fiscal no esté instalado.
      chatToast.show(
        "Este modo de facturación no imprime reporte X en papel: el turno sigue abierto.",
      );
      return;
    }
    setReportXStatus("printing");
    const done = () => setReportXStatus("done");
    const fail = () => setReportXStatus("error");
    try {
      // El modo pos80 declara su papel; los demás detectan el canal. Con el
      // servicio fiscal vivo el X sale por la máquina y un fallo es error; en
      // pos80 sale por la POS80 sin preguntar al servicio fiscal.
      const decision = await resolveTerminalChannel(
        cierreX.canalDeclarado ? { declaredChannel: cierreX.canalDeclarado } : {},
      );

      if (decision.channel === "fiscal") {
        // No tiene sentido pedirle un corte parcial a una POS80 cuando la
        // terminal emite por la maquina fiscal: si la maquina falla, se dice
        // por que y no se imprime por el otro canal.
        try {
          await fiscalPrinterClient.reportX();
          done();
          chatToast.show("Reporte X generado en la máquina fiscal (no cierra el turno).");
        } catch (e) {
          fail();
          chatToast.show(
            `El servicio fiscal está activo pero la máquina no generó el reporte X: ${
              e instanceof Error && e.message ? e.message : decision.reason
            }. No se imprime por la POS80.`,
          );
        }
        return;
      }

      // Canal POS80 (servicio fiscal ausente): el corte sale por la POS80, con
      // el mismo cuadre que el Z pero sin registrar nada.
      await prepairPrinter();
      const profile = useAuthStore.getState().profile;
      const pharmacyId = profile?.pharmacyId || profile?.id_group || "";
      await useCashierWorkflowStore.getState().load(pharmacyId || undefined);
      const { sessionInvoices, sessionTransactions } = useCashierWorkflowStore.getState();
      const { paymentBreakdown, deviationsByMethod, summary } = buildSessionSummary({
        sessionInvoices: sessionInvoices as Array<{ totalVes?: number }>,
        sessionTransactions: sessionTransactions as Array<{
          type?: string;
          paymentMethod?: string;
          amountVes?: number;
        }>,
      });
      const res = await runXReportFallback({
        header: {
          name: String(profile?.pharmacyName || profile?.name_group || profile?.name || ""),
          rif: String(profile?.rif || ""),
          address: String(profile?.pharmacyAddress || ""),
          phone: String(profile?.pharmacyPhone || ""),
        },
        pharmacyId,
        sessionInvoices: sessionInvoices as Array<{ controlNumber?: string; totalVes?: number }>,
        paymentBreakdown: paymentBreakdown,
        deviations: deviationsByMethod,
        reconciliation: summary.reconciliation,
        netTotal: summary.netTotal,
        rate: useCurrencyStore.getState().getEffectiveRate(),
        channel: decision,
        print: printNoFiscalTicket,
      });
      if (res.printed) {
        done();
        chatToast.show("Reporte X impreso en la POS80. El turno sigue abierto.");
      } else {
        fail();
        chatToast.show(`No se pudo imprimir el reporte X en la POS80: ${res.error || "error"}`);
      }
    } catch (e) {
      fail();
      chatToast.show(`Error al generar el reporte X: ${e instanceof Error ? e.message : "servicio no disponible"}`);
    } finally {
      setTimeout(() => setReportXStatus("idle"), 4000);
    }
  };

  const handlePairPos80 = async () => {
    setPos80Status("pairing");
    const res = await pairPrinter();
    if (res.printed) {
      setPos80Status("done");
      chatToast.show("Impresora POS80 emparejada. Los comprobantes saldrán por acá.");
    } else {
      setPos80Status("error");
      chatToast.show(`No se pudo emparejar la POS80: ${res.error || "error"}`);
    }
    setTimeout(() => setPos80Status("idle"), 4000);
  };

  return (
    <>
    <div className="flex flex-col gap-8 w-full">
      {/* --- SECCIÓN SUPERIOR: CONFIGURACIÓN Y ESTADO --- */}
      <div className="grid grid-cols-1 lg:grid-cols-[2.2fr_1fr] gap-8 items-start">
        
        {/* Card 1: Configuración Fiscal */}
        <div className="bg-white p-4 md:p-12 rounded-[2.5rem] shadow-sm border border-slate-100 flex flex-col gap-10">
          <div className="space-y-2">
            <h2 className="text-2xl font-black text-slate-800 tracking-tight">Configuración fiscal</h2>
            <p className="text-sm font-bold text-slate-400 max-w-2xl">Organiza la implementación fiscal y las acciones operativas en un solo bloque.</p>
          </div>

          <div className="flex flex-col gap-8 max-w-3xl">
            {/* Select: Implementación Fiscal */}
            <div className="flex flex-col gap-2.5">
              <label className="text-[12px] font-black text-slate-800 uppercase tracking-widest ml-1">
                Implementación Fiscal: <span className="text-red-500">*</span>
              </label>
              <div className="relative">
                <select
                  value={implementation}
                  onChange={handleImplementationChange}
                  className="w-full p-5 bg-[#E9E9E9] border-none rounded-2xl focus:bg-white focus:ring-4 focus:ring-blue-100 outline-none transition-all text-base font-bold text-slate-600 appearance-none pr-12"
                >
                  <option value="hka80">The Factory HKA</option>
                  <option value="bematech">Potencia de POS Venezuela</option>
                </select>
                <div className="absolute right-6 top-1/2 -translate-y-1/2 pointer-events-none text-slate-500">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M19 9l-7 7-7-7" /></svg>
                </div>
              </div>
            </div>

            {/* Selector: Puerto */}
            <div className="relative flex flex-col gap-2.5">
              <label className="text-[12px] font-black text-slate-800 uppercase tracking-widest ml-1">
                Puerto de la máquina fiscal: <span className="text-red-500">*</span>
              </label>
              <select
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full p-5 bg-[#E9E9E9] border-none rounded-2xl focus:bg-white focus:ring-4 focus:ring-blue-100 outline-none transition-all text-base font-bold text-slate-600 appearance-none pr-12"
              >
                {availablePorts.length === 0 && (
                  <option value="">No hay puertos detectados</option>
                )}
                {availablePorts.map((p) => (
                  <option key={p.device} value={p.device}>
                    {p.device}
                    {p.description ? ` — ${p.description}` : ""}
                    {p.interface === "usb" ? " (USB)" : p.interface === "serial" ? " (Serial)" : ""}
                    {p.fiscal ? " ★" : ""}
                  </option>
                ))}
              </select>
              <div className="pointer-events-none absolute right-6 top-1/2 -translate-y-1/2 text-slate-500">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M19 9l-7 7-7-7" /></svg>
              </div>
              {availablePorts.length > 0 && (
                <p className="text-[11px] font-bold text-slate-400 ml-1">
                  Puertos detectados por el servicio fiscal (USB/Serial según conexión). ★ = impresora fiscal identificada. Usá "Detectar impresora" para conectar automáticamente.
                </p>
              )}
            </div>
          </div>

          {/* Acciones */}
          <div className="flex flex-col gap-5 mt-2">
            <div className="flex items-center gap-2 text-xs font-bold">
              <span
                className={`inline-block w-2.5 h-2.5 rounded-full ${
                  serviceInstalled ? "bg-emerald-500" : serviceInstalled === null ? "bg-slate-300" : "bg-red-500"
                }`}
              />
              <span className="text-slate-500">
                {serviceInstalled === null
                  ? "Comprobando servicio fiscal…"
                  : serviceInstalled
                    ? `Servicio fiscal conectado — versión ${serviceVersion ?? "desconocida"}`
                    : "Servicio fiscal no conectado"}
              </span>
            </div>
            {/* Reactivación (S2/S4): el estado y su salida en el mismo lugar, así
                la persona ve el problema y el arreglo juntos. Solo se ofrece con
                el servicio NO vivo: con el servicio arriba (`vivo`) sería un
                click que no hace nada, y con POS 80 declarado (`no_aplica`) el
                servicio fiscal no participa de las ventas de esta farmacia.
                Es un ancla real -no `window.location`- para que el navegador
                maneje el protocolo y avise si no está registrado. */}
            {(serviceState === "sin_respuesta" || serviceState === "ausente") && (
              <div className="flex flex-col gap-2">
                <a
                  href={FISCAL_RESTART_PROTOCOL}
                  onClick={handleReactivateService}
                  className="inline-flex w-full items-center justify-center whitespace-normal break-words rounded-xl bg-[#0057FF] px-4 py-4 text-center text-[15px] font-black leading-snug text-white shadow-lg shadow-blue-100 transition-all hover:brightness-110 active:scale-95 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-blue-200 md:w-auto md:px-10 md:py-5"
                >
                  Reactivar servicio fiscal
                </a>
                <p className="text-[11px] font-bold text-slate-400 ml-1" aria-live="polite">
                  {reactivating
                    ? "Pidiendo la reactivación. Comprobando si el servicio vuelve a responder…"
                    : "Abre la tarea del instalador que vuelve a arrancar el servicio en esta PC. Después se comprueba si realmente volvió a responder."}
                </p>
              </div>
            )}
            {/* Phone (S3/S6): one column of full-width, 44px+ buttons; the text
                wraps instead of forcing the button wider than the card. From
                `md` up the original wrapping row is restored unchanged (S4). */}
            <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:gap-4">
              <button
                onClick={handleInstallService}
                disabled={installStatus === "installing"}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#16a34a] text-white font-black rounded-xl shadow-lg shadow-green-100 hover:brightness-110 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {installStatus === "installing"
                  ? serviceInstalled
                    ? "Buscando actualizaciones..."
                    : "Instalando servicio..."
                  : installStatus === "done"
                    ? "Listo"
                    : installStatus === "error"
                      ? "Reintentar"
                      : serviceInstalled
                        ? "Actualizar servicio"
                        : "Instalar servicio"}
              </button>
              {showManualInstall && (
                <button
                  onClick={handleDownloadInstaller}
                  className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#f59e0b] text-white font-black rounded-xl hover:brightness-110 transition-all active:scale-95 md:w-auto md:px-10 md:py-5"
                >
                  Descargar instalador (una sola vez)
                </button>
              )}
              <button
                onClick={handleDetectPort}
                disabled={portStatus === "saving"}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#7c3aed] text-white font-black rounded-xl shadow-lg shadow-purple-100 hover:brightness-110 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {portStatus === "saving" ? "Detectando..." : "Detectar impresora"}
              </button>
              <button
                onClick={handleSavePort}
                disabled={portStatus === "saving"}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#0057FF] text-white font-black rounded-xl shadow-lg shadow-blue-100 hover:brightness-110 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {portStatus === "saving"
                  ? "Guardando..."
                  : portStatus === "saved"
                    ? "Puerto guardado"
                    : portStatus === "error"
                      ? "Error al guardar"
                      : "Guardar Configuración Fiscal"}
              </button>
              <button
                onClick={() => setShowDiagnostic(true)}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#E0E3FF] text-[#4F46E5] font-black rounded-xl hover:brightness-105 transition-all active:scale-95 md:w-auto md:px-10 md:py-5"
              >
                Abrir Diagnóstico Fiscal
              </button>
            </div>
            <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:gap-4">
              <button
                onClick={handleReportX}
                disabled={reportXStatus === "printing"}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#0f766e] text-white font-black rounded-xl hover:brightness-125 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {reportXStatus === "printing"
                  ? "Imprimiendo reporte X..."
                  : reportXStatus === "done"
                    ? "Reporte X generado"
                    : reportXStatus === "error"
                      ? "Error en reporte X"
                      : "Generar reporte X"}
              </button>
              {/* Un solo boton para el cierre fiscal: imprimir el Z ya registra
                  el libro de ventas en el mismo paso. Cargar solo el libro es
                  excepcional (el papel ya salio, o el libro quedo pendiente) y
                  se elige dentro de la confirmacion, no como boton suelto. */}
              <button
                onClick={() => void requestZReport("print")}
                disabled={zGuardBusy !== null}
                title="Imprime el reporte Z en la máquina fiscal y lo registra: guarda la lectura de la máquina y arma el libro de venta en el mismo paso. Si el papel del Z ya salió, adentro podés registrar solo el libro."
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#1f2937] text-white font-black rounded-xl hover:brightness-125 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {zGuardBusy !== null ? "Verificando el día..." : "Reporte Z"}
              </button>
              <button
                onClick={handlePairPos80}
                disabled={!isWebUsbSupported() || pos80Status === "pairing"}
                title={isWebUsbSupported() ? "" : "Requiere Chrome/Edge"}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#0369a1] text-white font-black rounded-xl hover:brightness-125 transition-all active:scale-95 disabled:opacity-50 md:w-auto md:px-10 md:py-5"
              >
                {pos80Status === "pairing"
                  ? "Emparejando POS80..."
                  : pos80Status === "done"
                    ? "POS80 emparejada"
                    : pos80Status === "error"
                      ? "Error al emparejar"
                      : "Emparejar POS80"}
              </button>
              <button
                onClick={() => setShowZHistory(true)}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#374151] text-white font-black rounded-xl hover:brightness-125 transition-all active:scale-95 md:w-auto md:px-10 md:py-5"
              >
                Historial Z
              </button>
              <button
                onClick={() => handleAction("Ver Auditoria Fiscal")}
                className="w-full whitespace-normal break-words px-4 py-4 text-center text-[15px] leading-snug bg-[#7A3314] text-white font-black rounded-xl hover:brightness-110 transition-all active:scale-95 md:w-auto md:px-10 md:py-5"
              >
                Ver Auditoria Fiscal
              </button>
            </div>
          </div>
        </div>

        {/* Card 2: Estado Actual */}
        <div className="bg-white p-4 md:p-12 rounded-[2.5rem] shadow-sm border border-slate-100 flex flex-col gap-10">
          <div className="space-y-2">
            <h2 className="text-2xl font-black text-slate-800 tracking-tight">Estado actual</h2>
            <p className="text-sm font-bold text-slate-400">Resumen rápido de la implementación seleccionada y de las acciones disponibles.</p>
          </div>

          <div className="space-y-6">
            <div className="bg-[#F8FAFC] p-4 md:p-8 rounded-[2.5rem] border border-slate-50">
              <p className="text-[11px] font-black text-slate-400 uppercase tracking-widest mb-1.5">Implementación activa</p>
              <p className="text-base font-black text-slate-800">{implementation}</p>
            </div>

            <div className="bg-[#F8FAFC] p-4 md:p-8 rounded-[2.5rem] border border-slate-50">
              <p className="text-[11px] font-black text-slate-400 uppercase tracking-widest mb-1.5">Soporte adicional</p>
              <p className="text-base font-black text-emerald-600">Disponible</p>
            </div>
            
            <p className="text-xs font-bold text-slate-400 px-4 leading-relaxed">
              Soporte operativo para maquinas fiscales HKA80 y Bematech (Potencia de POS Venezuela).
            </p>
          </div>
        </div>
      </div>

      {/* --- SECCIÓN INFERIOR: SOPORTE POR IMPLEMENTACIÓN --- */}
      <div className="bg-white p-4 md:p-12 rounded-[3rem] shadow-sm border border-slate-100 space-y-10 mt-2">
        <div className="space-y-2">
          <h2 className="text-3xl font-black text-slate-800 tracking-tight leading-tight">Soporte por implementación</h2>
          <p className="text-base font-bold text-slate-400">Comparativa rápida para saber qué proveedor ofrece funciones adicionales.</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {FISCAL_SUPPORT_DATA.map((item) => (
            <div key={item.id} className="bg-[#F8FAFC] p-4 md:p-10 rounded-[2.5rem] border border-slate-100 flex flex-col gap-5">
              <div>
                <p className="text-lg font-black text-slate-800">{item.name}</p>
                <p className="text-[12px] font-black text-emerald-600 uppercase tracking-widest mt-1.5">{item.status}</p>
              </div>
              <p className="text-sm font-bold text-slate-400 leading-relaxed">
                {item.description}
              </p>
            </div>
          ))}
        </div>
      </div>
    </div>
      {zGuard && (
        <ZReportDayWarningDialog
          result={zGuard.result}
          mode={zGuard.mode}
          // El aviso dice si este cierre saca papel; con la bandera en `false` no
          // puede afirmar que el Z ya salió impreso.
          imprime={cierreZ.imprime}
          onCancel={() => setZGuard(null)}
          onConfirm={() => {
            const target = zGuard.mode;
            setZGuard(null);
            setShowZReport(target);
          }}
          // El aviso del dia tambien ofrece "solo registrar el libro": con un Z
          // ya emitido o sin poder verificar, esa es la salida que evita el
          // segundo papel.
          onChooseRegister={chooseZRegister}
        />
      )}
      {confirmZ && (
        <ZReportConfirmDialog
          mode={confirmZ}
          imprime={cierreZ.imprime}
          onCancel={() => setConfirmZ(null)}
          onConfirm={() => {
            const target = confirmZ;
            setConfirmZ(null);
            setShowZReport(target);
          }}
          // Misma salida que el aviso: reentra por la guardia del dia.
          onChooseRegister={chooseZRegister}
        />
      )}
      {showZReport && <ZReportDialog mode={showZReport} onClose={() => setShowZReport(null)} />}
      {showZHistory && <ZReportHistoryDialog onClose={() => setShowZHistory(false)} />}
      {showDiagnostic && <FiscalDiagnosticDialog onClose={() => setShowDiagnostic(false)} />}
    </>
  );
}