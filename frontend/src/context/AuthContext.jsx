/**
 * AuthContext.jsx — Multi-tenant
 * Armazena: token JWT, user { id, nome, email, role }, tenant { id, nome, status, ... }
 */
import { createContext, useState, useEffect, useContext, useCallback } from "react";
import { apiFetch } from "../api";

export const AuthContext = createContext({});

const TOKEN_KEY = "zapai_token";

function getStoredToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function AuthProvider({ children }) {
  const [token, setToken] = useState(getStoredToken());
  const [user, setUser] = useState(null);
  const [tenant, setTenant] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState("");
  const [sessionVersion, setSessionVersion] = useState(0);
  const [pausedBanner, setPausedBanner] = useState("");

  useEffect(() => {
    if (!token) {
      setLoading(false);
      setSessionError("");
      return;
    }
    let active = true;
    setLoading(true);
    setSessionError("");

    apiFetch("/api/auth/me")
      .then((res) => {
        if (!res.ok) {
          throw Object.assign(new Error("Não foi possível validar sua sessão no momento."), { status: res.status });
        }
        return res.json();
      })
      .then(({ user: u, tenant: t }) => {
        if (!active) return;
        setUser(u);
        setTenant(t);
        setSessionError("");
        if (t?.status !== "pausado") setPausedBanner("");
      })
      .catch((error) => {
        if (!active) return;
        if ([401, 403].includes(error.status)) {
          setToken(null);
          setUser(null);
          setTenant(null);
          setSessionError("");
          localStorage.removeItem(TOKEN_KEY);
        } else {
          setSessionError(error.message || "Falha de conexão ao carregar sua sessão.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token, sessionVersion]);

  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== null && event.key !== TOKEN_KEY) return;
      const nextToken = event.key === null ? null : event.newValue;
      setUser(null);
      setTenant(null);
      setSessionError("");
      setLoading(Boolean(nextToken));
      setToken(nextToken);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const onPaused = (event) => {
      const msg = event.detail?.error || "Assinatura pausada. Regularize seu plano em Configurações > Fatura & Plano.";
      setPausedBanner(msg);
      setTenant((prev) => (prev ? { ...prev, status: "pausado" } : prev));
    };
    window.addEventListener("zapai:subscription_paused", onPaused);
    return () => window.removeEventListener("zapai:subscription_paused", onPaused);
  }, []);

  const login = useCallback((newToken, userData, tenantData = null) => {
    localStorage.setItem(TOKEN_KEY, newToken);
    setToken(newToken);
    setUser(userData);
    setTenant(tenantData);
    setSessionError("");
    if (tenantData?.status !== "pausado") setPausedBanner("");
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem("sandbox_history");
    if (tenant?.id) {
      localStorage.removeItem(`sandbox_history_${tenant.id}`);
    }
    try {
      Object.keys(localStorage).forEach((key) => {
        if (key.startsWith("sandbox_history")) {
          localStorage.removeItem(key);
        }
      });
    } catch {}

    setToken(null);
    setUser(null);
    setTenant(null);
    setSessionError("");
    setPausedBanner("");
  }, [tenant]);

  const retrySession = useCallback(() => {
    setSessionVersion((v) => v + 1);
  }, []);

  const isSuperAdmin = user?.role === "super_admin";
  const subscriptionPaused = tenant?.status === "pausado" || Boolean(pausedBanner);

  return (
    <AuthContext.Provider
      value={{
        token,
        user,
        tenant,
        login,
        logout,
        loading,
        sessionError,
        retrySession,
        subscriptionPaused,
        pausedBanner,
        isSuperAdmin,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
