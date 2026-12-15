import { useState } from "react";
import { useAuth } from "@/modules/core/hooks/useAuth";
import { authService } from "@/modules/auth/api/auth.services";
import { CAPABILITIES } from "@/modules/offline/lib/platform.ts";
import { classifyLoginFailure, type LoginBlock } from "@/modules/offline/lib/login-gate.ts";

export const useLoginForm = () => {
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  // A1: bloqueo explicito de escritorio cuando falta internet para iniciar turno.
  const [loginBlock, setLoginBlock] = useState<LoginBlock | null>(null);

  const { login } = useAuth();

  const togglePassword = () => setShowPassword(!showPassword);

  const handleLogin = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsLoading(true);
    setError("");
    setLoginBlock(null);

    const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
      Promise.race([
        p,
        new Promise<T>((_, reject) =>
          setTimeout(
            () => reject(new Error("Tiempo de espera agotado al conectar. Reintentá.")),
            ms,
          ),
        ),
      ]);

    try {
      const data = await withTimeout(authService.login({ username, password }), 25000);

      if (data.success === false) {
        throw new Error(data.message || "Credenciales inválidas");
      }

      await withTimeout(
        login({
          isDirectLogin: "true",
          userData: JSON.stringify(data),
        }),
        15000,
      );

      try {
        localStorage.setItem("startedSession", "true");
      } catch (err) {
        console.warn("No se pudo guardar startedSession en localStorage", err);
      }
      setTimeout(() => window.location.assign("/panel"), 100);
    } catch (err: any) {
      // A1/A2: en escritorio un fallo de red es bloqueo explicito de internet
      // (y nunca abre sesion a medias); en la web se conserva el error normal.
      const fallo = classifyLoginFailure(err, { offlineEnabled: CAPABILITIES.offline });

      setError(fallo.message);
      setLoginBlock(fallo.block);
    } finally {
      setIsLoading(false);
    }
  };

  return {
    username,
    setUsername,
    password,
    setPassword,
    showPassword,
    togglePassword,
    isLoading,
    error,
    loginBlock,
    handleLogin,
  };
};
