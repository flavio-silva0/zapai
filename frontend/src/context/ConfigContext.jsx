/**
 * ConfigContext.jsx
 * Carrega e disponibiliza as configurações de branding do backend
 * (botName, botEmoji, clinica) para todos os componentes do frontend.
 */
import { createContext, useContext, useState, useEffect } from "react";
import { apiFetch } from "../api";

const ConfigContext = createContext({
  clinica: "ZapAI",
  botName: "ZapAI",
  botEmoji: "🤖",
  promptFile: "",
  loading: true,
});

export function ConfigProvider({ children }) {
  const [config, setConfig] = useState({
    clinica: "ZapAI",
    botName: "ZapAI",
    botEmoji: "🤖",
    promptFile: "",
    loading: true,
  });

  useEffect(() => {
    let active = true;
    apiFetch("/api/config")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const contentType = r.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) throw new Error("Resposta inválida");
        return r.json();
      })
      .then((data) => {
        if (!active) return;
        if (data && typeof data === "object" && !data.error) {
          setConfig((prev) => ({ ...prev, ...data, loading: false }));
        } else {
          setConfig((prev) => ({ ...prev, loading: false }));
        }
      })
      .catch(() => {
        if (active) setConfig((prev) => ({ ...prev, loading: false }));
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <ConfigContext.Provider value={config}>
      {children}
    </ConfigContext.Provider>
  );
}

export function useConfig() {
  return useContext(ConfigContext);
}
