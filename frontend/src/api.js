/**
 * api.js — Helper centralizado para chamadas ao backend
 *
 * Em desenvolvimento: usa /api/* (proxy do Vite → localhost:3001)
 * Em produção (Vercel): usa VITE_API_URL/* (Railway)
 */

const BASE_URL = (import.meta.env.VITE_API_URL ?? "").replace(/\/$/, "");

export function getStoredAuthToken() {
  return localStorage.getItem("zapai_token");
}

export function apiUrl(path) {
  return `${BASE_URL}${path}`;
}

/**
 * Resolve URL absoluta do backend (webhooks Stripe/Asaas/Meta exibidos na UI)
 */
export function resolveApiAbsoluteUrl(path) {
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  if (BASE_URL && /^https?:\/\//i.test(BASE_URL)) {
    return `${BASE_URL}${cleanPath}`;
  }
  const fallbackOrigin = typeof window !== "undefined" ? window.location.origin : "";
  return `${fallbackOrigin}${cleanPath}`;
}

// Armazena requisições GET em andamento para evitar chamadas simultâneas duplicadas
const inFlightGets = new Map();

/**
 * Fetch com tratamento inteligente de cabeçalhos e deduplicação de requisições GET simultâneas
 * @param {string} path - Caminho da API ex: "/api/patients"
 * @param {RequestInit} options - Opções do fetch (method, body, etc.)
 */
export async function apiFetch(path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const token = getStoredAuthToken();

  // In-flight deduplication apenas para GET
  const isGet = method === "GET" && !options.body;
  const inFlightKey = isGet ? `${token || "anon"}:${path}` : null;

  if (inFlightKey && inFlightGets.has(inFlightKey)) {
    try {
      const activeResponse = await inFlightGets.get(inFlightKey);
      return activeResponse.clone();
    } catch {
      // Se a requisição ativa falhar, prossegue com nova tentativa
    }
  }

  const headers = {
    Accept: "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  // Não adiciona Content-Type em GET ou quando o corpo for FormData/Blob/etc.
  const isJsonBody = options.body && typeof options.body === "string" && !headers["Content-Type"];
  if (isJsonBody && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
  }

  const fetchPromise = fetch(apiUrl(path), {
    ...options,
    method,
    headers,
  });

  if (inFlightKey) {
    inFlightGets.set(inFlightKey, fetchPromise);
  }

  try {
    const response = await fetchPromise;
    if (response.status === 402 && typeof window !== "undefined") {
      try {
        const clone = response.clone();
        const data = await clone.json();
        if (data?.code === "SUBSCRIPTION_PAUSED") {
          window.dispatchEvent(new CustomEvent("zapai:subscription_paused", { detail: data }));
        }
      } catch {}
    }
    return response;
  } finally {
    if (inFlightKey) {
      inFlightGets.delete(inFlightKey);
    }
  }
}

export function prepareWhatsAppSend(previous, patientId, texto) {
  if (previous?.patientId === patientId && previous.texto === texto) return previous;
  return { patientId, texto, requestId: crypto.randomUUID() };
}

export async function sendWhatsAppMessage({ patientId, texto, requestId }) {
  const response = await apiFetch(`/api/patients/${patientId}/send`, {
    method: "POST",
    body: JSON.stringify({ texto, requestId }),
  });
  const data = await response.json().catch(() => null);
  if (response.ok && data?.id) return data;
  throw Object.assign(new Error(data?.error || "Falha ao confirmar o envio pelo WhatsApp."), {
    definitive: [400, 404, 422].includes(response.status) || data?.code === "WA_REQUEST_CONFLICT",
    aiPaused: data?.aiPaused === true,
  });
}
