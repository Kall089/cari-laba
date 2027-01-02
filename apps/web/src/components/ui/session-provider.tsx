"use client";

import type { MeResponseDto } from "@carilaba/domain";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

import {
  ApiClientError,
  apiGet,
  apiPost,
  SESSION_EXPIRED_EVENT,
  setInMemoryCsrfToken,
} from "@/lib/ui/api-client";

interface SessionContextValue {
  readonly session: MeResponseDto | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refreshSession: () => Promise<MeResponseDto | null>;
  readonly logout: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<MeResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshSession = useCallback(async (): Promise<MeResponseDto | null> => {
    try {
      const data = await apiGet<MeResponseDto>("/api/me");
      setInMemoryCsrfToken(data.csrf.token);
      setSession(data);
      setError(null);
      return data;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setInMemoryCsrfToken(null);
        setSession(null);
        setError(null);
        if (pathname !== "/login") {
          router.replace("/login");
        }
        return null;
      }
      setError(
        err instanceof Error ? err.message : "Gagal memuat informasi sesi. Silakan muat ulang.",
      );
      return null;
    } finally {
      setLoading(false);
    }
  }, [pathname, router]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      try {
        const data = await apiGet<MeResponseDto>("/api/me");
        if (cancelled) return;
        setInMemoryCsrfToken(data.csrf.token);
        setSession(data);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiClientError && err.status === 401) {
          setInMemoryCsrfToken(null);
          setSession(null);
          setError(null);
          if (pathname !== "/login") {
            router.replace("/login");
          }
        } else {
          setError(
            err instanceof Error ? err.message : "Gagal memuat informasi sesi. Silakan muat ulang.",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [pathname, router]);

  useEffect(() => {
    const onExpired = () => {
      setInMemoryCsrfToken(null);
      setSession(null);
      router.replace("/login?sesi=berakhir");
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, [router]);

  const logout = useCallback(async () => {
    try {
      await apiPost("/api/auth/logout");
    } catch {
      // Clear local session state even if cookie was already revoked
    } finally {
      setInMemoryCsrfToken(null);
      setSession(null);
      router.replace("/login");
    }
  }, [router]);

  return (
    <SessionContext.Provider
      value={{
        session,
        loading,
        error,
        refreshSession,
        logout,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error("useSession harus digunakan di dalam SessionProvider.");
  }
  return ctx;
}
