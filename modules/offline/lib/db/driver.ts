// Driver SQLite del POS offline (S7, S8 / casos B1, B7, B9 de
// `odd/tasks/pos-offline-desktop.md`).
//
// `node:sqlite` se carga con `import()` dinamico a proposito: este modulo lo usa
// SOLO el sidecar de escritorio y el bundle web no debe resolverlo (caso G4). Si
// el runtime no lo tiene, el error aparece al abrir la base, no al importar el
// archivo.
//
// Un solo escritor: la base la abre el sidecar, nunca el WebView. Por eso no hay
// pool de conexiones ni reintentos de bloqueo: `busy_timeout` cubre el instante
// en que otro proceso del sidecar mira el archivo.
//
// Los pragmas de apertura son el contrato de durabilidad del turno:
// - `journal_mode = WAL`: la escritura es atomica por transaccion; un corte de
//   luz deja la base en el ultimo commit, nunca a medias (caso B1).
// - `synchronous = FULL`: el commit espera el fsync antes de dar la venta por
//   guardada. Cuesta rendimiento y es justamente lo que se necesita aqui.
// - `foreign_keys = ON`: una linea de orden sin su orden no entra.
// - `busy_timeout = 5000`: 5 s de espera antes de fallar por bloqueo.

/** Tipos que `node:sqlite` acepta como parametro ligado. */
export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlDriver {
  /** Clave de cifrado por campo (H3): acompaña al archivo de la base. */
  readonly fieldKey?: Buffer;
  exec(sql: string): void;
  run(sql: string, params?: SqlValue[]): void;
  all<T>(sql: string, params?: SqlValue[]): T[];
  get<T>(sql: string, params?: SqlValue[]): T | undefined;
  transaction<T>(fn: () => T): T;
  close(): void;
  pragma(name: string): unknown;
}

interface SqliteStatement {
  all(...params: SqlValue[]): unknown[];
  get(...params: SqlValue[]): unknown;
  run(...params: SqlValue[]): unknown;
}

interface SqliteDatabase {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

/** Forma minima que se usa de `node:sqlite`: sin tipos propios, sin acoplar la version. */
interface SqliteModule {
  DatabaseSync: new (filePath: string) => SqliteDatabase;
}

const OPENING_PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = FULL",
  "PRAGMA foreign_keys = ON",
  "PRAGMA busy_timeout = 5000",
] as const;

/**
 * Abre (o crea) la base local del POS.
 *
 * El import dinamico es deliberado: `node:sqlite` no debe entrar en el grafo del
 * bundle web ni en el type-check estatico.
 */
export async function openSqliteDriver(filePath: string): Promise<SqlDriver> {
  const sqliteModuleId = "node:sqlite";
  const sqlite = (await import(sqliteModuleId)) as SqliteModule;
  const crypto = await import("./field-crypto.ts");
  const fieldKey = crypto.resolveFieldKey(filePath);
  const db = new sqlite.DatabaseSync(filePath);

  for (const pragma of OPENING_PRAGMAS) {
    db.exec(pragma);
  }

  // Profundidad de la transaccion abierta. 0 = ninguna.
  let depth = 0;

  function exec(sql: string): void {
    db.exec(sql);
  }

  function run(sql: string, params: SqlValue[] = []): void {
    db.prepare(sql).run(...params);
  }

  function all<T>(sql: string, params: SqlValue[] = []): T[] {
    return db.prepare(sql).all(...params) as T[];
  }

  function get<T>(sql: string, params: SqlValue[] = []): T | undefined {
    return db.prepare(sql).get(...params) as T | undefined;
  }

  /**
   * Ejecuta `fn` dentro de una transaccion real: `BEGIN IMMEDIATE`, `COMMIT` al
   * volver y `ROLLBACK` si lanza. No hay transacciones anidadas: una llamada
   * dentro de otra se une a la transaccion ya abierta (no crea un savepoint), asi
   * que el fallo interno revierte TODO el trabajo exterior. Es lo correcto para
   * una venta: orden, items, stock y caja se guardan o no se guardan juntos.
   *
   * `fn` tiene que ser sincrona. Una `async fn` haria el commit antes de que su
   * trabajo termine, asi que se rechaza explicitamente en vez de corromper el
   * turno en silencio.
   */
  function transaction<T>(fn: () => T): T {
    if (depth > 0) {
      return fn();
    }

    db.exec("BEGIN IMMEDIATE");
    depth = 1;

    try {
      const result = fn();

      if (isPromiseLike(result)) {
        throw new Error(
          "transaction() no acepta funciones asincronas: el commit ocurriria antes de terminar el trabajo",
        );
      }

      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // La transaccion ya no estaba activa: el error que importa es el original.
      }
      throw error;
    } finally {
      depth = 0;
    }
  }

  /**
   * Lee un pragma como valor escalar. `PRAGMA` no admite parametros ligados, asi
   * que el nombre va interpolado: solo se pasa desde este modulo.
   */
  function pragma(name: string): unknown {
    const row = db.prepare(`PRAGMA ${name}`).get() as
      | Record<string, unknown>
      | undefined;

    if (!row) {
      return undefined;
    }

    const values = Object.values(row);
    return values.length > 0 ? values[0] : undefined;
  }

  function close(): void {
    db.close();
  }

  return { fieldKey, exec, run, all, get, transaction, close, pragma };
}

function isPromiseLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  return typeof (value as { then?: unknown }).then === "function";
}
