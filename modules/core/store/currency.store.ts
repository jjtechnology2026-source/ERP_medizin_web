import { create } from "zustand";
import { persist } from "zustand/middleware";
import axios from "axios";
import { rateRequest } from "@/modules/core/api/rate-request";
import { CAPABILITIES } from "@/modules/offline/lib/platform";

type RateSource = "api" | "manual";

interface CurrencyState {
  isDollar: boolean;
  rate: number;
  manualRate: number;
  rateSource: RateSource;
  initialized: boolean;
  isLoading: boolean;
  error: string | null;
}

interface CurrencyActions {
  toggleCurrency: () => void;
  setCurrency: (val: boolean) => void;
  fetchRate: () => Promise<void>;
  setManualRate: (rate: number) => void;
  setRateSource: (source: RateSource) => void;
  getEffectiveRate: () => number;
}

type CurrencyStore = CurrencyState & CurrencyActions;

export const useCurrencyStore = create<CurrencyStore>()(
  persist(
    (set, get) => ({
      isDollar: false,
      rate: 36.5,
      manualRate: 0,
      rateSource: "api",
      initialized: false,
      isLoading: false,
      error: null,

      toggleCurrency: () => set((s) => ({ isDollar: !s.isDollar })),

      setCurrency: (val: boolean) => set({ isDollar: val }),

      setManualRate: (manualRate: number) => set({ manualRate }),

      setRateSource: (rateSource: RateSource) => set({ rateSource }),

      fetchRate: async () => {
        set({ isLoading: true, error: null });
        try {
          const now = new Date();
          const formattedDate = `${now.getFullYear().toString().padStart(4, "0")}-${(now.getMonth() + 1).toString().padStart(2, "0")}-${now.getDate().toString().padStart(2, "0")}`;

          const request = rateRequest(CAPABILITIES, formattedDate);
          const { data } = await axios.post(request.baseUrl, {
            url: request.url,
            method: request.method,
            data: request.data,
            headers: { "Content-Type": "application/json" },
          });

          const rate = Number(data?.tipocambio) || 0;
          if (rate > 0) {
            set({ rate, initialized: true, isLoading: false });
          } else {
            set({ initialized: true, isLoading: false });
          }
        } catch {
          set({ initialized: true, isLoading: false, error: "Error al obtener tasa" });
        }
      },

      getEffectiveRate: () => {
        const { rate, manualRate, rateSource } = get();
        if (rateSource === "manual" && manualRate > 0) return manualRate;
        return rate > 0 ? rate : 36.5;
      },
    }),
    {
      name: "currency-storage",
      partialize: (state) => ({
        isDollar: state.isDollar,
        rate: state.rate,
        manualRate: state.manualRate,
        rateSource: state.rateSource,
      }),
      onRehydrateStorage: () => {
        return (state, error) => {
          if (error) return;
          state?.fetchRate();
        };
      },
    }
  )
);
