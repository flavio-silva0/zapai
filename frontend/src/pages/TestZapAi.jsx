import { useState, useRef, useEffect, useContext } from "react";
import { Link } from "react-router-dom";
import { Send, Trash2, Bot, User, Loader2, Clock, Radio, ArrowRight } from "lucide-react";
import { apiFetch } from "../api";
import { AuthContext } from "../context/AuthContext";

const DEBOUNCE_TEST_MS = 2500;
const QUICK_PROMPTS = [
  "Oi! Quais serviços vocês oferecem e quanto custa?",
  "Quais os horários de atendimento?",
  "Gostaria de agendar um horário.",
];

export default function TestZapAi() {
  const { token, tenant, user } = useContext(AuthContext);
  const tenantId = tenant?.id || "anon";
  const storageKey = `sandbox_history_${tenantId}_${user?.id || "anon"}`;
  const [loadedKey, setLoadedKey] = useState(null);
  const requestRef = useRef(null);

  const [mensagens, setMensagens] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [countdown, setCountdown] = useState(null);

  const bottomRef = useRef(null);
  const bufferRef = useRef([]);
  const timerRef = useRef(null);
  const countdownIntervalRef = useRef(null);

  useEffect(() => {
    clearTimeout(timerRef.current);
    clearInterval(countdownIntervalRef.current);
    bufferRef.current = [];
    requestRef.current?.abort();
    setLoading(false);
    setCountdown(null);
    setInput("");
    localStorage.removeItem(`sandbox_history_${tenantId}`);
    try {
      const salvas = localStorage.getItem(storageKey);
      setMensagens(salvas ? JSON.parse(salvas) : []);
    } catch {
      setMensagens([]);
    }
    setLoadedKey(storageKey);
  }, [storageKey, tenantId]);

  const displayBotName = tenant?.bot_name || "Assistente";
  const displayBotEmoji = tenant?.bot_emoji || "🤖";

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [mensagens, loading, countdown]);

  useEffect(() => {
    return () => {
      clearTimeout(timerRef.current);
      clearInterval(countdownIntervalRef.current);
      requestRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (tenant?.id && loadedKey === storageKey) {
      localStorage.setItem(storageKey, JSON.stringify(mensagens));
    }
  }, [mensagens, storageKey, tenant?.id, loadedKey]);

  const iniciarContagem = () => {
    clearInterval(countdownIntervalRef.current);
    setCountdown(Math.ceil(DEBOUNCE_TEST_MS / 1000));
    countdownIntervalRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(countdownIntervalRef.current);
          return null;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const enviarBuffer = async (baseHistorySnapshot = null) => {
    clearTimeout(timerRef.current);
    clearInterval(countdownIntervalRef.current);
    setCountdown(null);
    const buffer = [...bufferRef.current];
    bufferRef.current = [];
    if (buffer.length === 0) return;
    const textoCompleto = buffer.join("\n");
    setLoading(true);
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      let mensagensAnteriores = [...(baseHistorySnapshot || mensagens)];
      while (mensagensAnteriores.length > 0 && mensagensAnteriores[mensagensAnteriores.length - 1].role === "user") {
        mensagensAnteriores.pop();
      }

      const historicoAnterior = [];
      let lastRole = null;

      mensagensAnteriores
        .filter((m) => m.role !== "erro")
        .forEach((m) => {
          const currentRole = m.role === "ai" ? "model" : "user";
          if (currentRole === lastRole) {
            historicoAnterior[historicoAnterior.length - 1].parts[0].text += "\n" + m.texto;
          } else {
            historicoAnterior.push({ role: currentRole, parts: [{ text: m.texto }] });
            lastRole = currentRole;
          }
        });

      const res = await apiFetch("/api/admin/sandbox/chat", {
        method: "POST",
        signal: controller.signal,
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt_text: tenant?.prompt_text || "Você é a assistente virtual.",
          mensagemUsuario: textoCompleto,
          historicoAnterior,
        }),
      });
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok) throw new Error(data.error);
      try {
        localStorage.setItem(`zapai_sandbox_tested_${tenantId}`, "1");
      } catch {}
      setMensagens((prev) => [...prev, { role: "ai", texto: data.resposta }]);
    } catch (err) {
      if (controller.signal.aborted) return;
      setMensagens((prev) => [...prev, { role: "erro", texto: `Erro: ${err.message}` }]);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const enviar = (customText = null, immediate = false) => {
    const texto = (customText ?? input).trim();
    if (!texto || loading) return;
    if (customText == null) setInput("");
    const snapshot = [...mensagens];
    setMensagens((prev) => [...prev, { role: "user", texto }]);
    bufferRef.current.push(texto);
    clearTimeout(timerRef.current);
    if (immediate) {
      enviarBuffer(snapshot);
    } else {
      iniciarContagem();
      timerRef.current = setTimeout(() => enviarBuffer(snapshot), DEBOUNCE_TEST_MS);
    }
  };

  const resetar = () => {
    requestRef.current?.abort();
    setLoading(false);
    clearTimeout(timerRef.current);
    clearInterval(countdownIntervalRef.current);
    bufferRef.current = [];
    setCountdown(null);
    setMensagens([]);
    localStorage.removeItem(storageKey);
    localStorage.removeItem("sandbox_history");
  };

  const handleInput = () => {
    if (!loading && bufferRef.current.length > 0) {
      clearTimeout(timerRef.current);
      clearInterval(countdownIntervalRef.current);
      iniciarContagem();
      timerRef.current = setTimeout(() => enviarBuffer(), DEBOUNCE_TEST_MS);
    }
  };

  const handleKey = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      enviar();
    }
  };

  return (
    <div className="flex flex-col h-full p-4 sm:p-6 gap-4 sm:gap-5">
      {/* ── Header ── */}
      <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-[var(--clr-primary)] to-[var(--clr-info)] flex items-center justify-center shadow-lg shrink-0">
              <Bot size={16} className="text-white" />
            </div>
            <h1 className="font-display text-xl sm:text-2xl font-black text-[var(--text-primary)] truncate">
              Testar {displayBotName}
            </h1>
          </div>
          <p className="text-[var(--text-muted)] text-xs sm:text-sm">
            Simulação real · {displayBotName} aguarda {(DEBOUNCE_TEST_MS / 1000).toFixed(1)}s caso queira enviar várias mensagens seguidas
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {!tenant?.phone_number_id && (
            <Link
              to="/painel/canais"
              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-all shadow-xs"
            >
              <Radio size={13} />
              Conectar WhatsApp
              <ArrowRight size={12} />
            </Link>
          )}
          <button
            type="button"
            onClick={resetar}
            disabled={mensagens.length === 0 && !countdown}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-[var(--clr-danger)] bg-[var(--clr-danger)]/5 border border-[var(--clr-danger)]/20 rounded-xl transition-all disabled:opacity-30 hover:bg-[var(--clr-danger)]/10"
          >
            <Trash2 size={14} />
            Limpar conversa
          </button>
        </div>
      </div>

      {/* ── Chat Box ── */}
      <div className="flex-1 bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl overflow-hidden flex flex-col min-h-0">
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {mensagens.length === 0 && !countdown && !loading && (
            <div className="h-full flex flex-col items-center justify-center gap-4 py-6">
              <div className="relative">
                <div className="w-20 h-20 rounded-2xl bg-[var(--clr-primary)]/5 border border-[var(--clr-primary)]/10 flex items-center justify-center">
                  <Bot size={36} className="text-[var(--clr-primary)]/50" strokeWidth={1.5} />
                </div>
                <div className="absolute -top-2 -right-2">
                  <span className="w-6 h-6 rounded-full bg-[var(--clr-success)] flex items-center justify-center text-[10px] text-white">
                    ✓
                  </span>
                </div>
              </div>
              <div className="text-center">
                <p className="text-[var(--text-primary)] font-semibold mb-1">{displayBotName} online e pronta para responder!</p>
                <p className="text-[var(--text-muted)] text-sm max-w-sm">
                  Envie uma mensagem ou clique em um exemplo abaixo para simular um cliente no WhatsApp:
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-2 max-w-lg pt-1">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => enviar(q, true)}
                    className="px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--bg-base)] border border-[var(--border-medium)] text-[var(--text-primary)] hover:border-teal-500 transition-colors"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mensagens.map((msg, i) => {
            const isUser = msg.role === "user";
            const isErro = msg.role === "erro";
            return (
              <div key={i} className={`flex gap-3 ${isUser ? "flex-row-reverse" : ""}`}>
                <div
                  className={`w-8 h-8 rounded-xl shrink-0 flex items-center justify-center ${
                    isUser
                      ? "bg-[var(--clr-primary)]/20 text-cyan-700 dark:text-[var(--clr-primary)]"
                      : isErro
                        ? "bg-[var(--clr-danger)]/20 text-[var(--clr-danger)]"
                        : "bg-[var(--clr-info)]/20 text-violet-700 dark:text-[var(--clr-info)]"
                  }`}
                >
                  {isUser ? <User size={14} /> : <Bot size={14} />}
                </div>
                <div
                  className={`max-w-[75%] px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${
                    isUser
                      ? "bg-gradient-to-br from-teal-600 to-cyan-600 text-white rounded-2xl rounded-tr-sm shadow-md"
                      : isErro
                        ? "text-[var(--clr-danger)] bg-[var(--clr-danger)]/10 border border-[var(--clr-danger)]/20 rounded-2xl rounded-tl-sm"
                        : "bg-[var(--bg-surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-2xl rounded-tl-sm"
                  }`}
                >
                  {!isUser && !isErro && (
                    <span className="text-[10px] font-bold text-violet-700 dark:text-[var(--clr-info)] uppercase tracking-wider block mb-1">
                      {displayBotName} {displayBotEmoji}
                    </span>
                  )}
                  {msg.texto}
                </div>
              </div>
            );
          })}

          {countdown !== null && !loading && (
            <div className="flex gap-3 items-center flex-wrap">
              <div className="w-8 h-8 rounded-xl shrink-0 flex items-center justify-center bg-[var(--clr-warning)]/20 text-amber-700 dark:text-[var(--clr-warning)]">
                <Clock size={14} />
              </div>
              <div className="px-4 py-2.5 rounded-2xl rounded-tl-sm text-amber-800 dark:text-[var(--clr-warning)] bg-[var(--clr-warning)]/10 border border-[var(--clr-warning)]/25 text-xs sm:text-sm flex items-center gap-3">
                <span>
                  {displayBotName} aguardando mais mensagens... responde em <strong>{countdown}s</strong>
                </span>
                <button
                  type="button"
                  onClick={() => enviarBuffer()}
                  className="underline font-bold text-xs cursor-pointer"
                >
                  Responder agora
                </button>
              </div>
            </div>
          )}

          {loading && (
            <div className="flex gap-3">
              <div className="w-8 h-8 rounded-xl shrink-0 flex items-center justify-center bg-[var(--clr-info)]/20 text-[var(--clr-info)]">
                <Bot size={14} />
              </div>
              <div className="px-4 py-3 rounded-2xl rounded-tl-sm text-[var(--text-muted)] bg-[var(--bg-surface-hover)] border border-[var(--border-subtle)] text-sm flex items-center gap-2">
                <Loader2 size={14} className="animate-spin text-[var(--clr-info)]" />
                {displayBotName} está digitando...
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        {/* Input */}
        <div className="p-4 flex gap-3 shrink-0 border-t border-[var(--border-subtle)]">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKey}
            onInput={handleInput}
            placeholder={loading ? `Aguardando ${displayBotName}...` : "Digite sua mensagem e pressione Enter..."}
            rows={1}
            className="flex-1 input-premium resize-none"
            style={{ minHeight: "46px", maxHeight: "120px" }}
          />
          <button
            type="button"
            onClick={() => enviar()}
            disabled={loading || !input.trim()}
            aria-label="Enviar mensagem de teste"
            className="w-11 h-11 shrink-0 rounded-xl text-white flex items-center justify-center transition-all self-end disabled:opacity-40 disabled:cursor-not-allowed bg-gradient-to-br from-indigo-500 to-violet-600 hover:scale-105"
          >
            <Send size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
