"use client";

import { useState, useEffect } from "react";
import { SessionProvider } from "next-auth/react";
import { QueryClient, QueryClientProvider, QueryCache } from "@tanstack/react-query";
import AuthSync from "@/modules/auth/components/AuthSync";
import { MqttOrdersProvider } from "@/modules/marketplace/providers/MqttOrdersProvider";
import dynamic from "next/dynamic";

// Las notificaciones globales de pedidos son un overlay que sólo aparece cuando
// llega un evento, y traen `framer-motion` (~38 KB gzip) colgando del árbol de
// providers: eso metía la librería de animación en la carga inicial de TODAS las
// rutas. Como módulo aparte se descarga después de que la app ya es usable; el
// componente se monta igual, sólo llega un instante más tarde.
const GlobalOrderNotifications = dynamic(
  () => import("@/modules/marketplace/components/GlobalOrderNotifications"),
  { ssr: false },
);
import { NotificationProvider } from "./NotificationProvider";
import { ChatToastProvider } from "./ChatToastProvider";
import { useCurrencyStore } from "@/modules/core/store/currency.store";
import SessionTokenSync from "@/modules/core/lib/session-token-sync";
function CurrencyRatePoller() {
  const fetchRate = useCurrencyStore((s) => s.fetchRate);

  useEffect(() => {
    fetchRate();
    const interval = setInterval(fetchRate, 60000);
    return () => clearInterval(interval);
  }, [fetchRate]);

  return null;
}

export default function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    queryCache: new QueryCache({
      onError: (err: any) => {
        if (err.message?.includes("AUTENTICACION_REQUERIDA")) {
          alert("Sesión requerida: Por favor, inicia sesión.");
        }
      },
    }),
    defaultOptions: {
      queries: { staleTime: 60000, refetchOnWindowFocus: false, retry: 1 },
      mutations: {
        onError: (err: any) => console.error("[Mutation Error]", err),
      },
    },
  }));

  return (
    <QueryClientProvider client={queryClient}>
      {/* `refetchOnWindowFocus` en false: cada cambio de pestaña disparaba una
          lectura de sesión, y el token ya se refresca explícitamente ante un 401. */}
      <SessionProvider refetchOnWindowFocus={false}>
        {/* Publica la sesión del provider para que axios no pida sesión por request */}
        <SessionTokenSync />
        {/* AuthSync vive dentro del modulo auth y se encarga del store */}
        <AuthSync />
        <NotificationProvider>
          <ChatToastProvider>
          <MqttOrdersProvider>
            <GlobalOrderNotifications />
            <CurrencyRatePoller />
            {children}
          </MqttOrdersProvider>
          </ChatToastProvider>
        </NotificationProvider>
      </SessionProvider>
    </QueryClientProvider>
  );
}