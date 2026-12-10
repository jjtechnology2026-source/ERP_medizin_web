"use client";

import { useEffect } from "react";
import { useSession } from "next-auth/react";
import { setSessionSnapshot, type SessionData } from "@/modules/core/lib/session-token";

/**
 * Publica en `modules/core/lib/session-token` la sesión que `SessionProvider` ya
 * mantiene, para que el interceptor de axios resuelva el token sin pedir
 * `/api/auth/session` en cada request.
 *
 * No agrega red propia: `useSession` sólo lee el contexto del provider. Cubre
 * login, logout y el refetch por foco/visibilidad, porque todos terminan en un
 * cambio de `data`.
 */
export default function SessionTokenSync() {
  const { data: session, status } = useSession();

  useEffect(() => {
    // Mientras carga, `data` todavía no es la verdad: no se publica nada.
    if (status === "loading") return;
    setSessionSnapshot((session as SessionData) ?? null);
  }, [session, status]);

  return null;
}
