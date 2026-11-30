"use client";
import React from "react";
import { HiSearch, HiX, HiOutlineBell, HiOutlineUserCircle, HiOutlineLockClosed, HiOutlineClipboardList, HiOutlineLogout, HiOutlineShoppingCart, HiOutlineUser, HiOutlineInformationCircle, HiOutlineRefresh, HiOutlineCheckCircle, HiOutlineExclamationCircle } from "react-icons/hi";
import { motion } from "framer-motion";
import { useNotifications } from "@/modules/core/providers/NotificationProvider";
import { cn } from "@/modules/core/utils/ui";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import { useAuthStore } from "@/modules/auth/store/useAuthStore";
import { resolveModoFacturacion } from "@/modules/auth/api/auth.services";
import { resolveBillingBadge, type BillingBadgeTone } from "@/modules/auth/lib/billing-mode-badge";

/** Clases completas por tono: Tailwind no compone nombres dinámicos. */
const BADGE_TONE_CLASS: Record<BillingBadgeTone, string> = {
  emerald: "bg-emerald-50 text-emerald-700 border border-emerald-200",
  amber: "bg-amber-50 text-amber-700 border border-amber-200",
  sky: "bg-sky-50 text-sky-700 border border-sky-200",
};

export const SearchBar = ({ value, onChange }: any) => (
  <div className="relative flex-1 max-w-md hidden md:block group">
    <HiSearch className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 group-focus-within:text-blue-500" size={20} />
    <input type="text" placeholder="¿Qué buscas?" className="w-full bg-slate-50/80 border-2 border-transparent rounded-xl py-2.5 pl-12 pr-4 text-sm font-bold text-slate-600 focus:bg-white focus:border-blue-500/10 outline-none transition-all" value={value} onChange={(e) => onChange(e.target.value)} />
  </div>
);

export const CurrencySwitch = ({
  layout = "inline",
}: {
  /**
   * `inline` es la fila del navbar de desktop (sin cambios).
   * `stacked` es la variante del hub `/mas`, donde no hay ancho para la fila.
   */
  layout?: "inline" | "stacked";
} = {}) => {
  const stacked = layout === "stacked";
  const { isDollar, toggleCurrency, fetchRate, isLoading, rateSource,
    setRateSource, manualRate, setManualRate } = useCurrencyStore();
  const rate = useCurrencyStore((s) => s.getEffectiveRate());
  const initialized = useCurrencyStore((s) => s.initialized);
  const profile = useAuthStore((s) => s.profile);

  const displayRate = !initialized ? null : rate;
  const badge = resolveBillingBadge(resolveModoFacturacion(profile));
  const BadgeIcon =
    badge.mode === "digital"
      ? HiOutlineCheckCircle
      : badge.mode === "simple"
        ? HiOutlineInformationCircle
        : HiOutlineExclamationCircle;

  return (
    <div
      className={cn(
        "flex items-center gap-3 px-3 py-1.5 bg-slate-100/60 rounded-xl border border-slate-200/50 shadow-sm",
        stacked && "w-full flex-col items-stretch gap-2.5 p-3"
      )}
    >
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider select-none">Tasa:</span>
        {rateSource === "manual" ? (
          <input
            type="number"
            step="0.01"
            min="0"
            value={manualRate || ""}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              setManualRate(isNaN(v) ? 0 : v);
            }}
            onFocus={(e) => e.target.select()}
            className={cn(
              "min-w-[80px] bg-white border border-slate-200 rounded-xl py-1.5 px-3 text-sm font-black text-amber-600 text-center shadow-sm tabular-nums outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-100 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none",
              // 16px: por debajo iOS hace zoom al enfocar (spec S8).
              stacked && "text-base"
            )}
            placeholder="0.00"
          />
        ) : (
          <span className="min-w-[80px] bg-white border border-slate-200 rounded-xl py-1.5 px-3 text-sm font-black text-blue-600 text-center shadow-sm tabular-nums">
            {displayRate === null ? (
              <span className="text-slate-300 animate-pulse">---</span>
            ) : (
              `${rate.toFixed(2)}`
            )}
          </span>
        )}
        <span className="text-[11px] font-bold text-slate-500 select-none">Bs</span>
        <button
          onClick={fetchRate}
          disabled={isLoading}
          title="Sincronizar tasa oficial desde R4"
          className={cn(
            "p-1 text-slate-400 hover:text-blue-600 hover:bg-slate-200/50 rounded-lg transition-all cursor-pointer flex items-center justify-center disabled:opacity-50",
            isLoading && "animate-spin text-blue-600"
          )}
        >
          <HiOutlineRefresh size={14} />
        </button>
      </div>

      <div className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-xl p-0.5 shadow-sm">
        <button
          onClick={() => setRateSource("api")}
          className={cn(
            "px-2 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all",
            rateSource === "api"
              ? "bg-blue-600 text-white shadow"
              : "text-slate-400 hover:text-blue-600",
            stacked && "py-2"
          )}
        >
          API
        </button>
        <button
          onClick={() => setRateSource("manual")}
          className={cn(
            "px-2 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all",
            rateSource === "manual"
              ? "bg-amber-500 text-white shadow"
              : "text-slate-400 hover:text-amber-600",
            stacked && "py-2"
          )}
        >
          Manual
        </button>
      </div>

      <div className={cn("h-4 w-[1px] bg-slate-200", stacked && "hidden")} />

      <div
        className={cn(
          "flex items-center gap-1.5 px-2 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider select-none",
          BADGE_TONE_CLASS[badge.tone]
        )}
        title={badge.title}
      >
        <BadgeIcon size={14} />
        {badge.label}
      </div>

      <div className={cn("h-4 w-[1px] bg-slate-200", stacked && "hidden")} />

      <button
        onClick={toggleCurrency}
        aria-label={isDollar ? "Cambiar a bolívares" : "Cambiar a dólares"}
        className={cn(
          "relative w-14 h-7 rounded-full transition-all flex items-center px-1 shadow-sm",
          isDollar ? "bg-blue-600" : "bg-slate-300",
          stacked && "self-start"
        )}
      >
        <span
          className={cn(
            "absolute text-[10px] font-black text-white transition-all select-none",
            isDollar ? "left-2" : "right-2"
          )}
        >
          {isDollar ? "$" : "Bs"}
        </span>
        <div
          className={cn(
            "w-5 h-5 bg-white rounded-full shadow transition-transform",
            isDollar ? "translate-x-7" : "translate-x-0"
          )}
        />
      </button>
    </div>
  );
};

export const NotificationsDropdown = ({ onShowAll, onClose }: any) => {
  const { notifications, markAllAsRead } = useNotifications();
  const items = notifications.slice(0, 3);
  return (
    <>
      <div className="fixed inset-0 bg-slate-900/10 backdrop-blur-[2px] z-[90] lg:hidden" onClick={onClose} />
      <motion.div initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} className="fixed lg:absolute top-[70px] lg:top-[calc(100%+12px)] left-4 right-4 lg:left-auto lg:right-0 lg:w-[400px] bg-white border border-slate-100 rounded-[2.2rem] shadow-[0_20px_50px_rgba(0,0,0,0.1)] p-6 z-[100]">
        <div className="flex justify-between items-center mb-6 px-1">
          <h3 className="text-lg font-black text-slate-800 tracking-tight">Notificaciones</h3>
          <div className="flex items-center gap-2">
            <button onClick={markAllAsRead} className="text-[10px] font-bold text-blue-600 uppercase bg-blue-50 px-4 py-2 rounded-xl hover:bg-blue-100 transition-all">Marcar leído</button>
            <button onClick={onClose} className="lg:hidden p-2 bg-white border border-slate-100 text-slate-400 rounded-xl hover:bg-rose-50 hover:text-rose-500 transition-all shadow-sm">
              <HiX size={16} />
            </button>
          </div>
        </div>
        <div className="space-y-2">
          {items.length ? items.map((n: any) => (
            <div key={n.id} className="flex items-center gap-4 p-4 rounded-2xl hover:bg-slate-50 transition-all group cursor-pointer border border-transparent hover:border-slate-50">
              <div className={cn("w-11 h-11 rounded-full flex items-center justify-center shrink-0 text-white shadow-sm transition-all group-hover:scale-105", n.type === 'order' ? 'bg-cyan-400' : 'bg-blue-500')}>
                {n.type === 'order' ? <HiOutlineShoppingCart size={20} /> : <HiOutlineUser size={20} />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-black text-slate-800 truncate tracking-tight">{n.title}</p>
                <p className="text-[12px] text-slate-500 font-medium leading-tight truncate mt-0.5">{n.message}</p>
              </div>
            </div>
          )) : <div className="py-10 text-center text-slate-300 font-bold text-sm">Sin notificaciones</div>}
        </div>
        <button onClick={onShowAll} className="w-full mt-4 pt-4 border-t border-slate-50 text-xs font-black text-slate-400 hover:text-blue-600 transition-colors">Ver historial</button>
      </motion.div>
    </>
  );
};

export const ProfileDropdown = ({ onLogout }: { onLogout: () => void }) => {
  // No hay rutas de perfil / actividad / seguridad todavía, así que las filas son
  // botones reales (enfocables y anunciados) marcados como no disponibles en vez
  // de `<div>` inertes. Se activan cuando exista su pantalla.
  const items = [
    { icon: <HiOutlineUserCircle />, label: "Mi Perfil" },
    { icon: <HiOutlineClipboardList />, label: "Actividad" },
    { icon: <HiOutlineLockClosed />, label: "Seguridad" }
  ];
  return (
    <div className="absolute right-0 mt-3 w-64 bg-white border border-slate-100 rounded-[1.8rem] shadow-2xl p-4 z-[110] animate-in fade-in slide-in-from-top-2 duration-200">
      <div className="space-y-1">
        {items.map((it, i) => (
          <button
            key={i}
            type="button"
            disabled
            aria-disabled="true"
            title={`${it.label}: disponible próximamente`}
            className="flex min-h-[48px] w-full items-center gap-4 p-3.5 rounded-2xl text-left font-black text-sm text-slate-600 transition-all group disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span className="text-slate-400 transition-colors">{React.cloneElement(it.icon as any, { size: 22 })}</span>
            <span className="flex-1">{it.label}</span>
            <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-slate-400">
              Pronto
            </span>
          </button>
        ))}
        <div className="h-px bg-slate-50 my-3 mx-2" />
        <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onLogout(); }} className="flex items-center gap-4 min-h-[48px] w-full p-3.5 text-rose-500 hover:bg-rose-50 rounded-2xl transition-all font-black text-sm group cursor-pointer">
          <HiOutlineLogout size={22} className="group-hover:translate-x-1 transition-transform pointer-events-none" />
          <span className="pointer-events-none">Cerrar sesión</span>
        </button>
      </div>
    </div>
  );
};
