// Espacio en disco antes de cobrar (caso B8 de `odd/tasks/pos-offline-desktop.md`).
//
// El POS no puede enterarse de que el disco esta lleno recien cuando SQLite falla
// a mitad de la venta: se mira el espacio libre de la carpeta de la base ANTES de
// cobrar. El umbral es CHICO a proposito (20 MiB): una venta son unos pocos KB en
// SQLite, pero entre el commit y el checkpoint del WAL, mas el respaldo previo a
// migrar (F3), hace falta un margen que no dependa de que el disco este limpio.
//
// Si a pesar del chequeo SQLite falla por falta de espacio (`SQLITE_FULL`/`ENOSPC`),
// el error se traduce al mismo codigo `DISK_FULL` para que el cajero reciba la
// misma instruccion: liberar espacio, la venta en curso sigue en pantalla.

import { statfsSync } from "node:fs";

/** Variable de entorno para ajustar el umbral (en MiB). Sin ella vale el default. */
export const OFFLINE_DISK_MIN_FREE_MB_ENV = "OFFLINE_DISK_MIN_FREE_MB";

/** Umbral documentado: por debajo de 20 MiB libres la terminal no cobra (B8). */
export const DISK_FREE_THRESHOLD_BYTES = 20 * 1024 * 1024;

/** Codigo explicito con el que se rechaza una escritura sin espacio. */
export const DISK_FULL_CODE = "DISK_FULL";

/** `507 Insufficient Storage`: el request es valido pero la terminal no tiene donde guardarlo. */
export const DISK_FULL_STATUS = 507;

export const DISK_FULL_MESSAGE =
  "No hay espacio libre suficiente en el disco de la terminal: libera espacio antes de cobrar. No se guardó nada: la venta en curso sigue en pantalla.";

/** Lo minimo que se usa de `statfsSync`, para poder inyectarlo en pruebas. */
export interface DiskStatFs {
  bavail: number | bigint;
  bsize: number | bigint;
}

export type StatFsReader = (dir: string) => DiskStatFs;

export interface DiskSpaceReport {
  ok: boolean;
  freeBytes: number;
  thresholdBytes: number;
}

/** Umbral vigente en bytes (entorno o default). Un valor invalido no bloquea. */
export function diskFreeThresholdBytes(): number {
  const crudo = (process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] ?? "").trim();

  if (crudo === "") {
    return DISK_FREE_THRESHOLD_BYTES;
  }

  const mb = Number(crudo);

  if (!Number.isFinite(mb) || mb <= 0) {
    return DISK_FREE_THRESHOLD_BYTES;
  }

  return Math.round(mb * 1024 * 1024);
}

/** Bytes disponibles para usuarios sin privilegios en la carpeta dada. */
export function readFreeBytes(
  dir: string,
  statfs: StatFsReader = statfsSync as unknown as StatFsReader,
): number {
  const stats = statfs(dir);

  return Number(stats.bavail) * Number(stats.bsize);
}

/**
 * Espacio libre contra el umbral. Si el sistema no deja leer el espacio (raro),
 * no se inventa un bloqueo: la escritura sigue y SQLite dira la verdad.
 */
export function checkDiskSpace(
  dir: string,
  options: { thresholdBytes?: number; statfs?: StatFsReader } = {},
): DiskSpaceReport {
  const thresholdBytes = options.thresholdBytes ?? diskFreeThresholdBytes();

  try {
    const freeBytes = readFreeBytes(dir, options.statfs);

    return { ok: freeBytes >= thresholdBytes, freeBytes, thresholdBytes };
  } catch {
    return { ok: true, freeBytes: Number.NaN, thresholdBytes };
  }
}

const DISK_FULL_PATTERN = /SQLITE_FULL|database or disk is full|no space left on device/i;

/** `true` si el error de escritura es falta de espacio (SQLITE_FULL / ENOSPC). */
export function isDiskFullError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const conCodigo = error as Error & { code?: unknown; errcode?: unknown };

  if (conCodigo.code === "ENOSPC" || conCodigo.code === "SQLITE_FULL") {
    return true;
  }

  if (conCodigo.errcode === 13) {
    return true;
  }

  return DISK_FULL_PATTERN.test(error.message);
}

/** Cuerpo exacto del rechazo por falta de espacio. */
export function diskFullBody(): {
  success: false;
  offline: true;
  code: string;
  message: string;
} {
  return { success: false, offline: true, code: DISK_FULL_CODE, message: DISK_FULL_MESSAGE };
}
