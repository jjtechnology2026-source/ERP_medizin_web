import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DISK_FREE_THRESHOLD_BYTES,
  DISK_FULL_CODE,
  DISK_FULL_MESSAGE,
  OFFLINE_DISK_MIN_FREE_MB_ENV,
  checkDiskSpace,
  diskFreeThresholdBytes,
  isDiskFullError,
  readFreeBytes,
} from "./disk.ts";

// Espacio en disco antes de cobrar (caso B8 de `odd/tasks/pos-offline-desktop.md`).
//
// El POS no puede enterarse de que el disco esta lleno recien cuando SQLite falla
// a mitad de la venta: se mira el espacio libre de la carpeta de la base ANTES de
// cobrar, con un umbral chico y documentado. Y si SQLite igual falla por falta de
// espacio (`SQLITE_FULL`/`ENOSPC`), el error se traduce al mismo codigo explicito
// para que el cajero sepa que tiene que liberar espacio.

test("el umbral documentado es chico, positivo y el mensaje dice que hacer (B8)", () => {
  assert.equal(DISK_FREE_THRESHOLD_BYTES, 20 * 1024 * 1024);
  assert.equal(DISK_FULL_CODE, "DISK_FULL");
  assert.match(DISK_FULL_MESSAGE, /espacio/i);
  assert.match(DISK_FULL_MESSAGE, /venta en curso/i);
  assert.match(DISK_FULL_MESSAGE, /no se guardó nada/i);
});

test("menos espacio libre que el umbral se detecta como disco lleno (B8)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pos-offline-disk-"));

  try {
    const lleno = checkDiskSpace(dir, {
      thresholdBytes: 1024,
      statfs: () => ({ bavail: 0, bsize: 4096 }),
    });
    assert.deepEqual({ ...lleno }, { ok: false, freeBytes: 0, thresholdBytes: 1024 });

    const justo = checkDiskSpace(dir, {
      thresholdBytes: 1024,
      statfs: () => ({ bavail: 1, bsize: 1024 }),
    });
    assert.equal(justo.ok, true, "justo en el umbral todavia se cobra");

    const sano = checkDiskSpace(dir, {
      thresholdBytes: 1024,
      statfs: () => ({ bavail: 10, bsize: 4096 }),
    });
    assert.deepEqual({ ...sano }, { ok: true, freeBytes: 40960, thresholdBytes: 1024 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("el espacio libre real de la carpeta de la base se puede leer (B8)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pos-offline-disk-real-"));

  try {
    const libre = readFreeBytes(dir);
    assert.ok(Number.isFinite(libre) && libre > 0, `espacio libre inesperado: ${libre}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("el umbral se puede ajustar por entorno, con el default cuando falta o es invalido (B8)", () => {
  const previo = process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];

  try {
    delete process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];
    assert.equal(diskFreeThresholdBytes(), DISK_FREE_THRESHOLD_BYTES);

    process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = "64";
    assert.equal(diskFreeThresholdBytes(), 64 * 1024 * 1024);

    process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = "no-es-un-numero";
    assert.equal(diskFreeThresholdBytes(), DISK_FREE_THRESHOLD_BYTES);

    process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = "-5";
    assert.equal(diskFreeThresholdBytes(), DISK_FREE_THRESHOLD_BYTES);
  } finally {
    if (previo === undefined) {
      delete process.env[OFFLINE_DISK_MIN_FREE_MB_ENV];
    } else {
      process.env[OFFLINE_DISK_MIN_FREE_MB_ENV] = previo;
    }
  }
});

test("SQLITE_FULL y ENOSPC se reconocen como disco lleno y nada mas (B8)", () => {
  assert.equal(isDiskFullError(new Error("SQLITE_FULL: database or disk is full")), true);
  assert.equal(
    isDiskFullError(Object.assign(new Error("no space left on device"), { code: "ENOSPC" })),
    true,
  );
  assert.equal(
    isDiskFullError(Object.assign(new Error("database or disk is full"), { errcode: 13 })),
    true,
  );
  assert.equal(isDiskFullError(new Error("UNIQUE constraint failed: outbox.idempotency_key")), false);
  assert.equal(isDiskFullError(new Error("disk I/O error")), false);
  assert.equal(isDiskFullError(null), false);
  assert.equal(isDiskFullError("SQLITE_FULL"), false);
});
