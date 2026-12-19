// Binding del actualizador del ejecutable (S28 / casos F1, F5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El shell de Tauri expone tres comandos:
//   - `update_check`: consulta el endpoint firmado con `tauri-plugin-updater`.
//   - `update_gate`: pide al sidecar, por loopback, si la terminal puede
//     actualizarse (turno abierto / cola con pendientes).
//   - `update_install`: vuelve a pasar el portero y descarga e instala.
//
// Este modulo los compone con la maquina de estados pura (`update-state.ts`) y
// devuelve el estado visible. `invoke` se inyecta: asi las pruebas corren sin
// Tauri y el WebView no es la fuente de verdad de la plataforma (G3).
//
// EN WEB NO EXISTE: `resolveTauriInvoke` devuelve `null` cuando la capacidad
// `nativeUpdater` esta apagada, y `checkForUpdate`/`installUpdate` no llaman a
// nada (G1). Que `__TAURI_INTERNALS__` este inyectado a mano no cambia nada.

import { CAPABILITIES } from "./platform.ts";
import {
  resolveUpdateOutcome,
  type UpdateGateResult,
  type UpdateOutcome,
} from "./update-state.ts";

export const UPDATE_CHECK_COMMAND = "update_check";
export const UPDATE_GATE_COMMAND = "update_gate";
export const UPDATE_INSTALL_COMMAND = "update_install";

export type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriScope {
  __TAURI_INTERNALS__?: { invoke?: unknown };
}

/**
 * Devuelve el `invoke` real de Tauri solo si la plataforma es escritorio con
 * updater nativo y el WebView lo expone. En cualquier otro caso, `null`.
 */
export function resolveTauriInvoke(
  capabilities: { nativeUpdater: boolean } = CAPABILITIES,
  scope: TauriScope | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as TauriScope),
): TauriInvoke | null {
  if (capabilities.nativeUpdater !== true) {
    return null;
  }

  const interno = scope?.__TAURI_INTERNALS__;
  const invoke = interno?.invoke;

  if (typeof invoke !== "function") {
    return null;
  }

  return (command, args) =>
    (invoke as (cmd: string, payload?: Record<string, unknown>) => Promise<unknown>).call(
      interno,
      command,
      args,
    );
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function normalizarGate(raw: unknown): UpdateGateResult | null {
  if (!esRegistro(raw)) {
    return null;
  }

  const allowed = raw.allowed === true;
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter(
        (razon): razon is { code: string; message: string; counts?: never } =>
          esRegistro(razon) && typeof razon.code === "string" && typeof razon.message === "string",
      )
    : [];

  return {
    allowed,
    reasons: reasons.map((razon) => ({
      code: razon.code as UpdateGateResult["reasons"][number]["code"],
      message: razon.message,
      ...(esRegistro(razon.counts) ? { counts: razon.counts } : {}),
    })) as UpdateGateResult["reasons"],
  };
}

/**
 * Consulta si hay actualizacion y si la terminal puede instalarla.
 *
 * `null` cuando la plataforma no tiene updater (web). Cualquier fallo de la
 * consulta es `offline_or_unreachable`, nunca `up_to_date` (F5).
 */
export async function checkForUpdate(
  invoke: TauriInvoke | null,
  deps: { currentVersion?: string | null } = {},
): Promise<UpdateOutcome | null> {
  if (invoke === null) {
    return null;
  }

  let sonda: unknown;

  try {
    sonda = await invoke(UPDATE_CHECK_COMMAND);
  } catch (error) {
    return resolveUpdateOutcome({
      probe: {
        status: "unreachable",
        detail: error instanceof Error ? error.message : String(error),
      },
      currentVersion: deps.currentVersion ?? null,
    });
  }

  const probe = esRegistro(sonda)
    ? {
        status: typeof sonda.status === "string" ? sonda.status : "",
        version: typeof sonda.version === "string" ? sonda.version : "",
        currentVersion:
          typeof sonda.currentVersion === "string" ? sonda.currentVersion : null,
        detail: typeof sonda.detail === "string" ? sonda.detail : undefined,
      }
    : { status: "", version: "", currentVersion: null, detail: undefined };

  const currentVersion = probe.currentVersion ?? deps.currentVersion ?? null;

  if (probe.status !== "available") {
    return resolveUpdateOutcome({
      probe:
        probe.status === "up_to_date"
          ? { status: "up_to_date", ...(currentVersion === null ? {} : { currentVersion }) }
          : { status: "unreachable", ...(probe.detail === undefined ? {} : { detail: probe.detail }) },
      currentVersion,
    });
  }

  // F1: con actualizacion disponible se pregunta al sidecar si la terminal puede
  // instalarla. Si el portero no contesta, se difiere (falla cerrado).
  let gate: UpdateGateResult | null = null;

  try {
    gate = normalizarGate(await invoke(UPDATE_GATE_COMMAND));
  } catch {
    gate = null;
  }

  return resolveUpdateOutcome({
    probe: {
      status: "available",
      version: probe.version,
      ...(currentVersion === null ? {} : { currentVersion }),
    },
    gate,
    currentVersion,
  });
}

export interface InstallUpdateResult {
  ok: boolean;
  deferred: boolean;
  state: UpdateOutcome["state"];
  message: string;
  outcome: UpdateOutcome;
}

/**
 * Intenta instalar la actualizacion.
 *
 * Primero reevalua el estado: si esta diferida, no se invoca la instalacion (F1).
 * El shell vuelve a pasar el portero por su cuenta antes de descargar.
 */
export async function installUpdate(
  invoke: TauriInvoke | null,
  deps: { currentVersion?: string | null } = {},
): Promise<InstallUpdateResult | null> {
  if (invoke === null) {
    return null;
  }

  const outcome = await checkForUpdate(invoke, deps);

  if (outcome === null) {
    return null;
  }

  if (outcome.state !== "update_available") {
    return {
      ok: false,
      deferred: outcome.state === "deferred",
      state: outcome.state,
      message: outcome.message,
      outcome,
    };
  }

  try {
    const respuesta = await invoke(UPDATE_INSTALL_COMMAND);

    if (esRegistro(respuesta) && respuesta.deferred === true) {
      return {
        ok: false,
        deferred: true,
        state: "deferred",
        message: "La actualización se difirió: la terminal tiene turno abierto o pendientes.",
        outcome,
      };
    }

    if (esRegistro(respuesta) && respuesta.installed !== true) {
      return {
        ok: false,
        deferred: false,
        state: outcome.state,
        message:
          "No se pudo instalar la actualización: el shell no reportó la instalación aplicada.",
        outcome,
      };
    }

    return {
      ok: true,
      deferred: false,
      state: outcome.state,
      message: outcome.message,
      outcome,
    };
  } catch (error) {
    return {
      ok: false,
      deferred: false,
      state: outcome.state,
      message:
        "No se pudo instalar la actualización: " +
        (error instanceof Error ? error.message : String(error)),
      outcome,
    };
  }
}
