// Descarga y refresco del catalogo local del POS (S22, S5 / casos E3, E4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El catalogo se baja del mismo endpoint que usa el POS online
// (`GET /admin/Pharmacy/{id}/medications/cursor`) con el forwarder del sidecar y
// se guarda en `product_cache` con un TTL explicito (EFAULT: 5 minutos). Si la
// descarga falla, el catalogo anterior queda intacto: un refresco fallido nunca
// bloquea la venta ni vacia el cache.
//
// MQTT es notificacion; HTTP es la fuente. Cuando el suscriptor MQTT no esta
// conectado (o el broker no esta configurado), este modulo sigue refrescando por
// HTTP: en un loop periodico y despues de cada venta confirmada.

import type { SqlDriver } from "../lib/db/driver.ts";
import {
  DEFAULT_CATALOG_TTL_MS,
  isCatalogFresh,
  latestCatalogRow,
  normalizarVencimiento,
  searchProducts,
  upsertProducts,
  type CatalogProduct,
  type ProductUpsert,
} from "../lib/repos/catalog.ts";
import { recordCatalogChanges, type CatalogAuditChange } from "../lib/repos/catalog-audit.ts";
import { getMeta, setMeta } from "../lib/repos/meta.ts";
import type { Forwarder } from "./forward.ts";

/** Pagina maxima que acepta el backend en el listado de inventario. */
export const CATALOG_PAGE_LIMIT = 200;

/** Cada cuantos ms el loop revisa si el cache vencio (con el broker caido tambien). */
export const CATALOG_REFRESH_INTERVAL_MS = 60_000;

/** Tope de paginas por descarga: evita un loop si el backend manda un cursor repetido. */
const MAX_PAGES = 500;

export interface CatalogRefreshOptions {
  pharmacyId: string;
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  now?: string;
  ttlMs?: number;
  limit?: number;
  maxPages?: number;
  /** Fuerza una descarga nueva aunque haya otra en vuelo (post-venta). */
  forceFresh?: boolean;
}

export type CatalogRefreshResult =
  | {
      ok: true;
      skipped: boolean;
      products: number;
      pages: number;
      syncedAt: string | null;
      ttlAt: string | null;
    }
  | {
      ok: false;
      reason: "no-pharmacy" | "network" | "http" | "malformed";
      message: string;
    };

const inFlight = new WeakMap<object, Promise<CatalogRefreshResult>>();

/**
 * Descarga el catalogo completo y reemplaza el snapshot local.
 *
 * Primero junta todas las paginas y recien despues escribe en UNA transaccion:
 * si una pagina falla a mitad de camino no se guarda un catalogo a medias.
 */
export function refreshCatalog(
  driver: SqlDriver,
  forwarder: Forwarder,
  options: CatalogRefreshOptions,
): Promise<CatalogRefreshResult> {
  const existente = inFlight.get(driver);

  if (existente !== undefined) {
    if (options.forceFresh !== true) {
      return existente;
    }

    // Post-venta: la descarga en vuelo empezo antes de la venta confirmada y
    // trae stock viejo. Se encadena otra descarga nueva para cuando termine.
    const siguiente = existente
      .then(
        () => descargarYGuardar(driver, forwarder, options),
        () => descargarYGuardar(driver, forwarder, options),
      )
      .finally(() => {
        if (inFlight.get(driver) === siguiente) {
          inFlight.delete(driver);
        }
      });
    inFlight.set(driver, siguiente);
    return siguiente;
  }

  const promesa = descargarYGuardar(driver, forwarder, options).finally(() => {
    if (inFlight.get(driver) === promesa) {
      inFlight.delete(driver);
    }
  });

  inFlight.set(driver, promesa);

  return promesa;
}

async function descargarYGuardar(
  driver: SqlDriver,
  forwarder: Forwarder,
  options: CatalogRefreshOptions,
): Promise<CatalogRefreshResult> {
  const pharmacyId = typeof options.pharmacyId === "string" ? options.pharmacyId.trim() : "";

  if (pharmacyId === "") {
    return { ok: false, reason: "no-pharmacy", message: "falta pharmacyId para descargar el catalogo" };
  }

  const nowIso = canonical(options.now ?? new Date().toISOString());
  const ttlMs = normalizarTtl(options.ttlMs);
  const limit = normalizarLimit(options.limit);
  const maxPages = normalizarPaginas(options.maxPages);
  const ttlAt = new Date(Date.parse(nowIso) + ttlMs).toISOString();

  const recogidos: ProductUpsert[] = [];
  const vistos = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;

  while (pages < maxPages) {
    const headers = await resolverCabeceras(options.headers);
    const url = construirUrl(pharmacyId, limit, cursor);

    let respuesta;
    try {
      respuesta = await forwarder.forward({ url, method: "GET", headers });
    } catch (error) {
      return {
        ok: false,
        reason: "network",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (!respuesta.ok) {
      return { ok: false, reason: "network", message: respuesta.message };
    }

    if (respuesta.status < 200 || respuesta.status >= 300) {
      return {
        ok: false,
        reason: "http",
        message: `el backend respondio ${respuesta.status} al descargar el catalogo`,
      };
    }

    const cuerpo = extraerCuerpo(respuesta.body);
    const lista = cuerpo === null ? null : cuerpo.medications;

    if (!Array.isArray(lista)) {
      return {
        ok: false,
        reason: "malformed",
        message: "la respuesta del catalogo no trae medications",
      };
    }

    pages += 1;

    for (const item of lista) {
      const mapeado = mapearProducto(item, pharmacyId, nowIso, ttlAt);

      if (mapeado !== null) {
        recogidos.push(mapeado);
      }
    }

    const nextCursor = texto(cuerpo?.next_cursor ?? cuerpo?.cursor);
    const hasMore =
      typeof cuerpo?.has_more === "boolean" ? cuerpo.has_more : nextCursor !== null;

    if (!hasMore || nextCursor === null || vistos.has(nextCursor)) {
      break;
    }

    vistos.add(nextCursor);
    cursor = nextCursor;
  }

  // Recien con todas las paginas juntas se reemplaza el snapshot: o entra el
  // catalogo completo o queda el anterior.
  //
  // E5: antes de pisar el cache se comparan los precios y el stock descargados
  // contra los valores locales. Lo que el ERP importo mientras el POS estaba
  // offline queda auditado en la MISMA transaccion que el snapshot nuevo; las
  // ventas ya cobradas no se tocan.
  const cambios = recogidos.length > 0 ? collectCatalogChanges(driver, recogidos, nowIso) : [];

  if (recogidos.length > 0 || cambios.length > 0) {
    driver.transaction(() => {
      if (recogidos.length > 0) {
        upsertProducts(driver, recogidos, { now: nowIso });
      }

      recordCatalogChanges(driver, cambios);
    });
  }

  // La frescura del snapshot se guarda tambien en meta: una farmacia sin
  // productos (lista vacia valida) no tiene filas en product_cache y, sin esto,
  // el TTL nunca avanzaria y se redescargaria el catalogo en cada tick.
  setMeta(driver, snapshotKey(pharmacyId), JSON.stringify({ syncedAt: nowIso, ttlAt }));

  return {
    ok: true,
    skipped: false,
    products: recogidos.length,
    pages,
    syncedAt: nowIso,
    ttlAt,
  };
}

/**
 * Refresca solo si el snapshot vencio (o nunca se bajo). Dentro del TTL no toca
 * la red. Un fallo no borra el catalogo vigente.
 */
export async function refreshCatalogIfStale(
  driver: SqlDriver,
  forwarder: Forwarder,
  options: CatalogRefreshOptions,
): Promise<CatalogRefreshResult> {
  const nowIso = canonical(options.now ?? new Date().toISOString());
  const ttlMs = normalizarTtl(options.ttlMs);
  const fila = latestCatalogRow(driver);
  const metaSnap = leerSnapshotMeta(driver, options.pharmacyId);
  const syncedAt = metaSnap?.syncedAt ?? fila?.syncedAt ?? null;
  const ttlAt = metaSnap?.ttlAt ?? fila?.ttlAt ?? null;

  if (syncedAt !== null && isCatalogFresh({ syncedAt, ttlAt } as CatalogProduct, nowIso, ttlMs)) {
    return {
      ok: true,
      skipped: true,
      products: 0,
      pages: 0,
      syncedAt,
      ttlAt,
    };
  }

  return refreshCatalog(driver, forwarder, { ...options, now: nowIso, ttlMs });
}

let loopStarted = false;
let loopOptions: (CatalogRefreshOptions & { intervalMs?: number }) | null = null;
let loopForwarder: Forwarder | null = null;

/**
 * Loop periodico de refresco por HTTP. Corre siempre, este o no conectado el
 * suscriptor MQTT: con el broker caido (E4) el catalogo sigue actualizandose.
 * Cada tick solo pide red si el TTL vencio.
 */
export function ensureCatalogRefreshLoop(
  driver: SqlDriver,
  forwarder: Forwarder,
  options: CatalogRefreshOptions & { intervalMs?: number },
): boolean {
  // La terminal puede cambiar de farmacia/turno: el loop sigue usando las
  // opciones vigentes y no queda pegado a la primera apertura.
  loopOptions = options;
  loopForwarder = forwarder;

  if (loopStarted) return true;

  loopStarted = true;
  const intervalMs =
    typeof options.intervalMs === "number" &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : CATALOG_REFRESH_INTERVAL_MS;

  const correr = async () => {
    try {
      // Corre con o sin MQTT: con el broker caido (E4) este es el camino que
      // mantiene el catalogo; con el broker vivo es la red de seguridad del TTL.
      if (loopOptions !== null && loopForwarder !== null) {
        await refreshCatalogIfStale(driver, loopForwarder, loopOptions);
      }
    } catch {
      // Un refresco fallido se reintenta en el proximo tick; nunca tira la caja.
    }
  };

  const timer = setInterval(() => void correr(), intervalMs);
  (timer as { unref?: () => void }).unref?.();

  void correr();

  return true;
}

/** Solo para tests: apaga el loop periodico. */
export function resetCatalogRefreshLoopForTests(): void {
  loopStarted = false;
  loopOptions = null;
  loopForwarder = null;
}

function snapshotKey(pharmacyId: string): string {
  return `catalog_snapshot:${pharmacyId}`;
}

function leerSnapshotMeta(
  driver: SqlDriver,
  pharmacyId: string,
): { syncedAt: string; ttlAt: string | null } | null {
  const raw = getMeta(driver, snapshotKey(pharmacyId));

  if (raw === null) return null;

  try {
    const parsed = JSON.parse(raw) as { syncedAt?: unknown; ttlAt?: unknown };

    if (typeof parsed.syncedAt !== "string" || parsed.syncedAt.trim() === "") return null;

    return {
      syncedAt: parsed.syncedAt,
      ttlAt: typeof parsed.ttlAt === "string" ? parsed.ttlAt : null,
    };
  } catch {
    return null;
  }
}

function construirUrl(pharmacyId: string, limit: number, cursor: string | null): string {
  const params = new URLSearchParams({ limit: String(limit) });

  if (cursor !== null) {
    params.set("cursor", cursor);
  }

  return `/admin/Pharmacy/${encodeURIComponent(pharmacyId)}/medications/cursor?${params.toString()}`;
}

async function resolverCabeceras(
  headers: CatalogRefreshOptions["headers"],
): Promise<Record<string, string> | undefined> {
  if (typeof headers === "function") {
    return await headers();
  }

  return headers;
}

function extraerCuerpo(body: unknown): Record<string, unknown> | null {
  if (esRegistro(body)) {
    if (Array.isArray(body.medications)) {
      return body;
    }

    if (esRegistro(body.data) && Array.isArray(body.data.medications)) {
      return body.data;
    }
  }

  return null;
}

function mapearProducto(
  raw: unknown,
  pharmacyId: string,
  syncedAt: string,
  ttlAt: string,
): ProductUpsert | null {
  if (!esRegistro(raw)) {
    return null;
  }

  const barCode = texto(raw.barCode ?? raw.bar_code) ?? "";
  const productId = texto(raw.product_id ?? raw.productId) ?? barCode;

  if (productId === "") {
    return null;
  }

  const name = texto(raw.name) ?? barCode;
  const price = aCentimos(raw.price) ?? 0;
  const basePrice = aCentimos(raw.base_price ?? raw.basePrice) ?? price;
  const stockRaw = numero(raw.stock);
  const stockServer = stockRaw === null ? 0 : Math.round(stockRaw);
  const lote = typeof raw.lote === "string" ? raw.lote.trim() : "";
  const controlled = controladoDe(raw.controlled);
  // E6: el listado del backend expone `vencimiento` ("YYYY-MM-DD") del lote. Se
  // guarda por producto/lote para poder marcar el lote vencido en la venta; una
  // fecha ausente o ilegible queda NULL y nunca se marca nada.
  const vencimiento = normalizarVencimiento(raw.vencimiento ?? raw.fecha_vencimiento_lote);
  const vatRaw = numero(raw.vat);
  const vat = vatRaw === null ? 0 : Math.max(0, Math.round(vatRaw));

  return {
    productId,
    pharmacyId,
    lote,
    barCode: barCode === "" ? null : barCode,
    name,
    price,
    basePrice,
    stockServer,
    vat,
    controlled,
    vencimiento,
    stockServerAt: syncedAt,
    syncedAt,
    ttlAt,
  };
}

/**
 * Diferencias entre el cache local y lo que acaba de traer el servidor (E5).
 *
 * Solo compara lotes que YA estaban en el cache: la primera descarga o un
 * producto nuevo no son "un cambio del ERP mientras el POS estaba offline". El
 * stock comparado es el del servidor cacheado (`stock_server`), no el stock
 * efectivo: una venta local pendiente no es una importacion del ERP.
 */
function collectCatalogChanges(
  driver: SqlDriver,
  recogidos: readonly ProductUpsert[],
  detectedAt: string,
): CatalogAuditChange[] {
  const existentes = new Map<string, CatalogProduct>();

  for (const fila of searchProducts(driver, {})) {
    existentes.set(claveDeCache(fila.productId, fila.lote), fila);
  }

  const cambios: CatalogAuditChange[] = [];

  for (const item of recogidos) {
    const lote = item.lote ?? "";
    const previa = existentes.get(claveDeCache(item.productId, lote));

    if (previa === undefined) {
      continue;
    }

    const serverPrice = item.price;
    const serverStock = item.stockServer ?? 0;

    if (previa.price === serverPrice && previa.stockServer === serverStock) {
      continue;
    }

    cambios.push({
      productId: item.productId,
      lote,
      localPrice: previa.price,
      localStock: previa.stockServer,
      serverPrice,
      serverStock,
      detectedAt,
    });
  }

  return cambios;
}

function claveDeCache(productId: string, lote: string): string {
  return `${productId}\u0000${lote}`;
}

function controladoDe(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }

  if (value === 1 || value === 0) {
    return value === 1;
  }

  if (typeof value === "string") {
    const limpio = value.trim().toLowerCase();
    if (limpio === "true" || limpio === "1") return true;
    if (limpio === "false" || limpio === "0") return false;
  }

  return null;
}

function aCentimos(value: unknown): number | null {
  const n = numero(value);

  return n === null ? null : Math.round(n * 100);
}

function numero(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value.trim() || Number.NaN) : value;

  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function texto(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const limpio = value.trim();

  return limpio === "" ? null : limpio;
}

function esRegistro(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizarTtl(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_CATALOG_TTL_MS;
}

function normalizarLimit(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CATALOG_PAGE_LIMIT;
  }

  return Math.min(200, Math.max(1, Math.trunc(value)));
}

function normalizarPaginas(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return MAX_PAGES;
  }

  return Math.trunc(value);
}

function canonical(value: string): string {
  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`fecha invalida al refrescar el catalogo: ${JSON.stringify(value)}`);
  }

  return new Date(parsed).toISOString();
}
