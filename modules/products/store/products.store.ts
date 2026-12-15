import { create } from "zustand";
import { Medication, StockFilter } from "@/modules/products/types/products.types";
import { productsService } from "@/modules/products/api/products.service";
import { shouldWriteInventory, buildIncreaseItem } from "@/modules/products/lib/inventory-write";
import type { PricingSnapshot } from "@/modules/products/lib/inventory-write";
import { saveErrorMessage } from "@/modules/products/lib/save-error";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { mqttServer } from "@/modules/core/mqtt/advanced-service";
import { MQTT_TOPICS } from "@/modules/core/mqtt/topics";
import { DtoUpdateMedications } from "@/proto/interfaces/dto";

// Tamaño de página del inventario. Paginación clásica (page-based): se pide una
// página a la vez con offset; NO se precarga todo el inventario.
export const INVENTORY_PAGE_SIZE = 10;

// Tamaño de cada sección del `searchFeed`: la modal de búsqueda de Caja va
// acumulando secciones a medida que el usuario scrollea, así que se piden más
// productos por request que en la paginación de pantalla.
export const SEARCH_FEED_PAGE_SIZE = 20;

/**
 * Feed acumulado de la modal de búsqueda de Caja. Vive aparte de `inventory` a
 * propósito: `inventory` sigue siendo "la página actual" y la comparten
 * TabInventory y el marketplace, que collinean con paginación y con upserts
 * optimistas. Acumular ahí los rompería.
 */
export interface SearchFeed {
  items: Medication[];
  /** Cursor devuelto por el backend para pedir la sección siguiente. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Primera sección: reemplaza la lista. */
  isLoading: boolean;
  /** Secciones siguientes: se agregan al final. */
  isLoadingMore: boolean;
  error: string | null;
  query: string;
  stockFilter: "in" | "out" | null;
}

const emptySearchFeed = (): SearchFeed => ({
  items: [],
  nextCursor: null,
  hasMore: false,
  isLoading: false,
  isLoadingMore: false,
  error: null,
  query: "",
  stockFilter: null,
});

/**
 * Agrega una sección al feed descartando las filas cuyo barCode ya está
 * cargado, para no repetir productos ni claves de React.
 */
const mergeByBarCode = (prev: Medication[], next: Medication[]): Medication[] => {
  if (next.length === 0) return prev;
  const seen = new Set(prev.map((m) => m.barCode).filter(Boolean));
  const fresh = next.filter((m) => {
    if (!m.barCode) return true;
    if (seen.has(m.barCode)) return false;
    seen.add(m.barCode);
    return true;
  });
  return fresh.length > 0 ? [...prev, ...fresh] : prev;
};

/**
 * ¿Quedan páginas después de la recién cargada?
 *
 * El backend solo manda `has_more` cuando la paginación es por cursor; en las
 * peticiones por `offset` devuelve `total` pero no el flag, así que tomarlo
 * tal cual dejaba el botón "Siguiente" siempre deshabilitado (con 22 productos
 * el pie decía "Página 1 de 3" pero no había forma de avanzar). Cuando el flag
 * no dice nada, se deriva del total.
 */
const resolveHasMore = (
  res: { has_more: boolean; total: number | null; medications: Medication[] },
  offset: number,
): boolean => {
  if (res.has_more) return true;
  if (res.total == null) return false;
  return offset + res.medications.length < res.total;
};

interface ProductsState {
  /** Solo la página actual del inventario. */
  inventory: Medication[];
  /** Feed acumulado y autocargado de la modal de búsqueda de Caja. */
  searchFeed: SearchFeed;
  catalog: Medication[];
  isLoading: boolean;
  isInitialLoad: boolean;
  hasMore: boolean;
  page: number;
  inventoryTotal: number | null;
  lowStockCount: number | null;
  error: string | null;
  filter: StockFilter;
  /** Filtro de existencia del inventario: null = todos, "in" = con stock, "out" = sin stock. */
  stockFilter: "in" | "out" | null;
  searchQuery: string;
  editMode: boolean;
  currentMedicine: Partial<Medication> | null;
  lastPharmacyId: string | null;
  _fetchPromise: Promise<void> | null;
  _countsPharmacyId: string | null;
  recentMutations: Record<string, number>;
  /** Motivo del último guardado fallido (`saveMedicine`), con el texto del backend cuando lo hay. */
  lastSaveError: string | null;
}

interface ProductsActions {
  fetchInventory: (force?: boolean) => Promise<void>;
  setPage: (page: number) => Promise<void>;
  searchInventory: (text: string) => Promise<void>;
  searchFeedLoad: (opts: { query: string; stockFilter: "in" | "out" | null }) => Promise<void>;
  searchFeedNext: () => Promise<void>;
  searchFeedReset: () => void;
  refreshCounts: (force?: boolean) => Promise<void>;
  findInventoryItem: (barCode: string, opts?: { strict?: boolean }) => Promise<Medication | null>;
  fetchCatalog: (force?: boolean) => Promise<void>;
  setFilter: (filter: StockFilter) => void;
  setStockFilter: (stockFilter: "in" | "out" | null) => void;
  setSearchQuery: (query: string) => void;
  setEditMode: (mode: boolean) => void;
  setCurrentMedicine: (med: Partial<Medication> | null) => void;
  saveMedicine: (medicine: Medication) => Promise<boolean>;
  updateMedicineDetails: (
    barCode: string,
    changes: Partial<Medication>,
  ) => Promise<boolean>;
  addToInventory: (medications: Medication[]) => void;
  deleteMedicine: (barCode: string) => Promise<void>;
  decrementStock: (items: { barCode: string; quantity: number }[]) => void;
  applyInventoryUpdate: (updates: { barCode: string; stock: number }[]) => void;
  getLowStockCount: () => number;
  clearStorage: () => void;
}

type ProductsStore = ProductsState & ProductsActions;

const initialFilters = {
  filter: "GENERAL" as StockFilter,
  stockFilter: null as "in" | "out" | null,
  searchQuery: "",
  editMode: false,
  currentMedicine: null,
};

export const useProductsStore = create<ProductsStore>()((set, get) => {
  // Dedup de la carga de una pagina por clave: si dos componentes piden la misma
  // pagina a la vez, comparten una sola peticion.
  let pageInflight: { key: string; promise: Promise<void> } | null = null;

  // Generacion del searchFeed. Cada busqueda nueva (o un reset) la incrementa, de
  // modo que la respuesta de una peticion que quedo en vuelo se descarta si ya no
  // es la mas reciente: sin esto, una respuesta lenta de "aspi" puede pintar
  // resultados de "aspirina".
  let feedSeq = 0;

  /** Carga una pagina concreta (page-based, offset). */
  const loadPage = async (page: number) => {
    const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
    if (!pharmacyId) {
      set({ isLoading: false });
      return;
    }
    const { searchQuery, filter, stockFilter } = get();
    const safePage = Math.max(1, page);
    const offset = (safePage - 1) * INVENTORY_PAGE_SIZE;

    const key = `${pharmacyId}|${searchQuery}|${filter}|${stockFilter ?? "all"}|${safePage}`;
    if (pageInflight && pageInflight.key === key) return pageInflight.promise;

    const promise = (async () => {
      set({ isLoading: true, error: null });
      try {
        const res = await productsService.getCursorInventory(pharmacyId, {
          offset,
          limit: INVENTORY_PAGE_SIZE,
          query: searchQuery || undefined,
          lowStock: filter === "LOW",
          stockFilter: stockFilter ?? undefined,
        });
        set({
          inventory: res.medications,
          hasMore: resolveHasMore(res, offset),
          page: safePage,
          isLoading: false,
          isInitialLoad: false,
          lastPharmacyId: pharmacyId,
          error: null,
        });
      } catch {
        set({
          inventory: [],
          hasMore: false,
          isLoading: false,
          isInitialLoad: false,
          error: "Error al cargar inventario",
        });
      }
    })();

    pageInflight = { key, promise };
    try {
      await promise;
    } finally {
      if (pageInflight?.promise === promise) pageInflight = null;
    }
  };

  return {
    inventory: [],
    searchFeed: emptySearchFeed(),
    catalog: [],
    isLoading: true,
    isInitialLoad: true,
    hasMore: false,
    page: 1,
    inventoryTotal: null,
    lowStockCount: null,
    error: null,
    ...initialFilters,
    lastPharmacyId: null,
    _fetchPromise: null,
    _countsPharmacyId: null,
    recentMutations: {},
    lastSaveError: null,

    clearStorage: () => {
      feedSeq++;
      set({
        inventory: [],
        searchFeed: emptySearchFeed(),
        catalog: [],
        isLoading: false,
        isInitialLoad: true,
        hasMore: false,
        page: 1,
        inventoryTotal: null,
        lowStockCount: null,
        error: null,
        ...initialFilters,
        lastPharmacyId: null,
        _countsPharmacyId: null,
      });
    },

    fetchInventory: async (force = false) => {
      const { inventory, lastPharmacyId, _fetchPromise } = get();
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
      if (!pharmacyId) {
        if (inventory.length === 0) set({ isLoading: true });
        return;
      }
      if (!force && inventory.length > 0 && lastPharmacyId === pharmacyId && get().page === 1) return;
      if (_fetchPromise) return _fetchPromise;

      const promise = (async () => {
        await loadPage(1);
        void get().refreshCounts();
      })();

      set({ _fetchPromise: promise });
      try {
        await promise;
      } finally {
        set({ _fetchPromise: null });
      }
    },

    setPage: async (page) => {
      await loadPage(page);
    },

    searchInventory: async (text) => {
      set({ searchQuery: text });
      await loadPage(1);
    },

    searchFeedLoad: async ({ query, stockFilter }) => {
      const seq = ++feedSeq;
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;

      // Limpia de entrada: la seccion anterior no debe quedar visible mientras
      // llega la nueva busqueda.
      set({ searchFeed: { ...emptySearchFeed(), isLoading: true, query, stockFilter } });
      if (!pharmacyId) {
        if (seq === feedSeq) set({ searchFeed: { ...emptySearchFeed(), query, stockFilter } });
        return;
      }

      try {
        const res = await productsService.getCursorInventory(pharmacyId, {
          limit: SEARCH_FEED_PAGE_SIZE,
          query: query || undefined,
          stockFilter: stockFilter ?? undefined,
        });
        if (seq !== feedSeq) return;
        set({
          searchFeed: {
            items: res.medications,
            // Si el backend dice que hay mas pero no manda cursor, se trata como
            // fin de lista: sin cursor no hay forma de seguir, y reintentarlo
            // solo repetiria la ultima pagina.
            nextCursor: res.next_cursor,
            hasMore: res.has_more && !!res.next_cursor,
            isLoading: false,
            isLoadingMore: false,
            error: null,
            query,
            stockFilter,
          },
        });
      } catch {
        if (seq !== feedSeq) return;
        set({
          searchFeed: {
            ...emptySearchFeed(),
            error: "No se pudieron cargar los productos",
            query,
            stockFilter,
          },
        });
      }
    },

    searchFeedNext: async () => {
      const feed = get().searchFeed;
      if (!feed.hasMore || feed.isLoading || feed.isLoadingMore || !feed.nextCursor) return;

      const seq = feedSeq;
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
      set({ searchFeed: { ...feed, isLoadingMore: true, error: null } });
      if (!pharmacyId) {
        if (seq === feedSeq) set({ searchFeed: { ...get().searchFeed, isLoadingMore: false } });
        return;
      }

      try {
        const res = await productsService.getCursorInventory(pharmacyId, {
          limit: SEARCH_FEED_PAGE_SIZE,
          cursor: feed.nextCursor,
          query: feed.query || undefined,
          stockFilter: feed.stockFilter ?? undefined,
        });
        if (seq !== feedSeq) return;
        const current = get().searchFeed;
        const items = mergeByBarCode(current.items, res.medications);
        set({
          searchFeed: {
            ...current,
            items,
            nextCursor: res.next_cursor,
            // Una seccion que no aporta ninguna fila nueva significa que el
            // backend se quedo sin datos: seguir pidiendo solo repetiria la
            // ultima pagina indefinidamente.
            hasMore: res.has_more && !!res.next_cursor && items.length > current.items.length,
            isLoadingMore: false,
            error: null,
          },
        });
      } catch {
        if (seq !== feedSeq) return;
        // Lo ya cargado se conserva y hasMore sigue en true: el boton de
        // reintentar vuelve a disparar searchFeedNext con el mismo cursor.
        set({
          searchFeed: {
            ...get().searchFeed,
            isLoadingMore: false,
            error: "No se pudo cargar más productos",
          },
        });
      }
    },

    searchFeedReset: () => {
      feedSeq++;
      set({ searchFeed: emptySearchFeed() });
    },

    refreshCounts: async (force = false) => {
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
      if (!pharmacyId) return;
      // Los conteos son caros (scan agregado): se calculan una vez por farmacia.
      if (!force && get()._countsPharmacyId === pharmacyId) return;
      try {
        const res = await productsService.getCursorInventory(pharmacyId, {
          limit: 1,
          resumen: true,
        });
        set({
          inventoryTotal: res.total ?? null,
          lowStockCount: res.lowStockCount ?? null,
          _countsPharmacyId: pharmacyId,
        });
      } catch {
        // conteos son best-effort
      }
    },

    findInventoryItem: async (barCode, opts) => {
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
      if (!pharmacyId || !barCode) return null;
      try {
        const page = await productsService.getCursorInventory(pharmacyId, {
          query: barCode,
          limit: 10,
        });
        return (
          page.medications.find((m) => m.barCode === barCode) ??
          page.medications[0] ??
          null
        );
      } catch (error) {
        // strict rethrows so the caller can tell a real failure apart from a
        // genuine miss; the read-only consumers keep the null-on-miss default.
        if (opts?.strict) throw error;
        return null;
      }
    },

    addToInventory: (medications) => {
      const { inventory } = get();
      const map = new Map(inventory.map((m) => [m.barCode, m]));
      medications.forEach((m) => {
        if (m.barCode) map.set(m.barCode, m);
      });
      set({ inventory: Array.from(map.values()) });
    },

    fetchCatalog: async (force?: boolean) => {
      const { catalog } = get();
      if (!force && catalog.length > 0) return;
      set({ isLoading: true, error: null });
      try {
        // La búsqueda la hace el servidor (`/admin/products/search`, con índice
        // full-text). Acá sólo se trae la primera página para que la pantalla
        // tenga algo antes de escribir: el backend acota `size` a 1..=100 desde
        // el 12/12 y un pedido de 5.000 devuelve 400, que dejaba el catálogo
        // vacío y la búsqueda sin resultados.
        const page = await productsService.getCatalog(undefined, 100);
        console.log("[fetchCatalog] primera pagina:", page.medications.length);
        set({ catalog: page.medications, isLoading: false });
      } catch (e: any) {
        // El servidor explica el motivo (por ejemplo el tope de página o un
        // código duplicado); mostrarlo evita el «Request failed with status 400».
        const message =
          typeof e?.response?.data === "string" && e.response.data.trim()
            ? e.response.data
            : "Error al cargar catálogo";
        console.error("[fetchCatalog] Failed:", message, e);
        set({ isLoading: false, error: message });
      }
    },

    setFilter: (filter) => {
      set({ filter });
      void loadPage(1);
    },

    setStockFilter: (stockFilter) => {
      set({ stockFilter });
      void loadPage(1);
    },

    setSearchQuery: (searchQuery) => set({ searchQuery }),

    setEditMode: (editMode) => set({ editMode }),

    setCurrentMedicine: (currentMedicine) => set({ currentMedicine }),

    saveMedicine: async (medicine) => {
      set({ lastSaveError: null });
      const pharmacyId = useAuthStore.getState().profile?.pharmacyId;
      const barCode = medicine.barCode || "";
      const stockDelta = typeof medicine.stock === "number" ? medicine.stock : 0;

      // Existence is resolved against the authoritative server source, not the
      // in-memory page (size 10). A request failure is fatal for this save:
      // no write, no optimistic update, no success (PERSIST-3).
      let serverExisting: Medication | null;
      try {
        serverExisting = await get().findInventoryItem(barCode, { strict: true });
      } catch (error) {
        console.error("[saveMedicine] findInventoryItem error:", error);
        set({ lastSaveError: saveErrorMessage(error) });
        return false;
      }

      // Catalog upsert. For an existing row keep the server stock/quantity so the
      // catalog is not rewritten with the stock delta.
      try {
        if (serverExisting) {
          await productsService.createProduct({
            ...medicine,
            stock: serverExisting.stock ?? 0,
            quantity: serverExisting.quantity ?? 0,
          });
        } else {
          await productsService.createProduct(medicine);
        }
      } catch (error) {
        console.error("API error while saving medicine:", error);
        set({ lastSaveError: saveErrorMessage(error) });
        return false;
      }

      const submitted: PricingSnapshot = {
        price: medicine.price,
        minimum: medicine.minimum,
        discount: medicine.discount,
        basePrice: medicine.basePrice,
        profitPercentage: medicine.profitPercentage,
        // VAT participates so a VAT-only edit is not silently skipped.
        vat: medicine.vat,
      };

      // Decision table (design Decision 3): `found` writes on a stock delta or a
      // pricing change; `missing` writes on a stock delta or hasPricing. A lot-only
      // or pure no-op save skips the increase entirely, so no backend propagation
      // fires (LOT-REQ).
      const shouldWrite = shouldWriteInventory({
        stockDelta,
        submitted,
        existing: serverExisting,
      });

      if (!shouldWrite) {
        void get().refreshCounts(true);
        return true;
      }

      const { inventory } = get();
      const previousInventory = inventory;
      const localExisting = inventory.find((m) => m.barCode === barCode && m.barCode);

      // Optimistic upsert, rooted on the server-resolved stock when present.
      const baseStock = serverExisting?.stock ?? localExisting?.stock ?? 0;
      const baseQuantity =
        serverExisting?.quantity ?? localExisting?.quantity ?? medicine.quantity ?? 0;
      const optimistic: Medication = {
        ...(localExisting ?? serverExisting ?? medicine),
        ...medicine,
        stock: baseStock + stockDelta,
        quantity: baseQuantity,
      };
      const optimisticMap = new Map(inventory.map((m) => [m.barCode, m]));
      optimisticMap.set(barCode, optimistic);
      set({ inventory: Array.from(optimisticMap.values()) });

      try {
        if (pharmacyId) {
          await productsService.increaseInventory(pharmacyId, [
            buildIncreaseItem(medicine, stockDelta),
          ]);
        }
      } catch (e) {
        // Revert the optimistic upsert and surface the failure to the caller.
        // A failed write must NOT stamp recentMutations: the optimistic stock
        // was rolled back, so an echo arriving later must still be applied.
        console.error("[saveMedicine] increaseInventory error:", e);
        set({ inventory: previousInventory, lastSaveError: saveErrorMessage(e) });
        return false;
      }

      // Record the optimistic mutation so the MQTT echo is not added twice.
      if (stockDelta > 0) {
        set({ recentMutations: { ...get().recentMutations, [barCode]: Date.now() } });
      }

      void get().refreshCounts(true);
      return true;
    },

    updateMedicineDetails: async (barCode, changes) => {
      const trimmedName =
        typeof changes.name === "string" ? changes.name.trim() : undefined;
      if (!barCode || (changes.name !== undefined && !trimmedName)) {
        set({ lastSaveError: "El nombre del producto no puede quedar vacío." });
        return false;
      }
      set({ lastSaveError: null });

      // La verdad del producto vive en el servidor: la página en memoria tiene 10
      // filas y puede no incluirlo. Sin esa base no se escribe, porque el backend
      // mapea `ProductUpdateDto` con `unwrap_or_default()` y una clave ausente
      // borra la columna guardada.
      let serverExisting: Medication | null;
      try {
        serverExisting = await get().findInventoryItem(barCode, { strict: true });
      } catch (error) {
        console.error("[updateMedicineDetails] findInventoryItem error:", error);
        set({ lastSaveError: saveErrorMessage(error) });
        return false;
      }
      if (!serverExisting) {
        set({ lastSaveError: "No se encontró el producto en el servidor." });
        return false;
      }

      const updated: Medication = {
        ...serverExisting,
        ...changes,
        barCode,
        name: trimmedName ?? serverExisting.name ?? "",
      };

      try {
        await productsService.updateProduct(updated);
      } catch (error) {
        console.error("[updateMedicineDetails] updateProduct error:", error);
        set({ lastSaveError: saveErrorMessage(error) });
        return false;
      }

      const { inventory, catalog, currentMedicine } = get();
      const merge = (m: Medication) => (m.barCode === barCode ? { ...m, ...updated } : m);
      set({
        currentMedicine:
          currentMedicine?.barCode === barCode
            ? { ...currentMedicine, ...updated }
            : currentMedicine,
        inventory: inventory.map(merge),
        catalog: catalog.map(merge),
      });
      void get().refreshCounts(true);
      return true;
    },

    deleteMedicine: async (barCode) => {
      const { inventory } = get();
      try {
        await productsService.deleteProduct(barCode);
      } catch (error) {
        console.error("API error while deleting medicine:", error);
      }
      const updated = inventory.filter((m) => m.barCode !== barCode);
      set({ inventory: updated });

      try {
        const authState = useAuthStore.getState();
        const pharmacyId = authState.profile?.pharmacyId;
        if (pharmacyId) {
          const agentId = (authState.profile as any)?.id_agent || (authState.profile as any)?.agentId || "web";
          const dto: any = {
            idAgent: agentId,
            idPharmacy: pharmacyId,
            medications: [{ barCode, quantity: 0 }],
          };
          const buf = DtoUpdateMedications.encode(dto).finish();
          mqttServer.publish(MQTT_TOPICS.inventoryDecrease(pharmacyId), buf, agentId).catch(() => {});
        }
      } catch (e) {}

      void get().refreshCounts(true);
    },

    decrementStock: (items) => {
      const { inventory, recentMutations } = get();
      const now = Date.now();
      const updated = inventory.map((med) => {
        const item = items.find((i) => i.barCode === med.barCode);
        if (item) {
          recentMutations[med.barCode] = now;
          return { ...med, stock: Math.max(0, (med.stock ?? 0) - item.quantity) };
        }
        return med;
      });
      set({ inventory: updated, recentMutations: { ...recentMutations } });
    },

    applyInventoryUpdate: (updates) => {
      const { inventory } = get();
      const updated = inventory.map((med) => {
        const update = updates.find((u) => u.barCode === med.barCode);
        if (update) {
          return { ...med, stock: update.stock };
        }
        return med;
      });
      set({ inventory: updated });
    },

    getLowStockCount: () => {
      const { lowStockCount } = get();
      return lowStockCount ?? 0;
    },
  };
});
