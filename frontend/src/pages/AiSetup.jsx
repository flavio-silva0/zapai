import { useContext, useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { AuthContext } from "../context/AuthContext";
import { CheckCircle, Save, X, Sparkles, Edit2, User, MessageSquare, Target, Clock, Smile, Bot, ArrowRight, FileCode2 } from "lucide-react";
import { apiFetch, getStoredAuthToken } from "../api";

const FALLBACK_TEMPLATES = [
  {
    id: "dental",
    niche: "dental",
    title: "Clínica Odontológica",
    content: "Você é a atendente virtual de uma clínica odontológica. Atenda com empatia, tire dúvidas sobre avaliação, limpeza, clareamento e implantes, pergunte preferência de dia/horário para agendamento e encaminhe casos de dor aguda ou convênios específicos para a recepção.",
  },
  {
    id: "salao",
    niche: "salao",
    title: "Barbearia & Salão",
    content: "Você é a atendente de uma barbearia/salão moderno. Informe valores de corte, barba e combos, horários de funcionamento, endereço e convide o cliente a escolher um horário na agenda.",
  },
  {
    id: "estetica",
    niche: "estetica",
    title: "Clínica de Estética",
    content: "Você é a consultora de uma clínica de estética. Acolha o interesse em procedimentos faciais e corporais, explique que avaliações são personalizadas e agende uma avaliação presencial.",
  },
  {
    id: "imobiliaria",
    niche: "imobiliaria",
    title: "Imobiliária",
    content: "Você é a atendente de uma imobiliária. Descubra se o cliente busca compra ou aluguel, região desejada, número de quartos e faixa de orçamento antes de conectar com o corretor.",
  },
];

function Field({ label, hint, children }) {
  return (
    <label className="block w-full">
      <span className="block text-[11px] font-bold uppercase tracking-widest mb-2 text-[var(--text-muted)]">
        {label}
      </span>
      {children}
      {hint && <p className="text-[11px] mt-1.5 text-[var(--text-muted)]">{hint}</p>}
    </label>
  );
}

function getSliderDescriptor(label, value) {
  if (label === "Formalidade") {
    if (value <= 25) return "Muito Descontraído";
    if (value <= 50) return "Casual & Amigável";
    if (value <= 75) return "Profissional & Polido";
    return "Altamente Formal";
  }
  if (label === "Empatia") {
    if (value <= 25) return "Pragmático & Direto";
    if (value <= 55) return "Atencioso & Educado";
    if (value <= 85) return "Caloroso & Empático";
    return "Altamente Acolhedor";
  }
  if (label === "Objetividade") {
    if (value <= 25) return "Muito Detalhado";
    if (value <= 55) return "Consultivo & Didático";
    if (value <= 80) return "Direto ao Ponto";
    return "Ultra Sucinto";
  }
  return `${value}%`;
}

function ToneSlider({ label, leftLabel, rightLabel, value, onChange, icon: Icon }) {
  const descriptor = getSliderDescriptor(label, value);
  return (
    <div className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-xl p-4 transition-all hover:border-[var(--clr-primary)]/40">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center bg-[var(--clr-info)]/10 text-[var(--clr-info)] border border-[var(--clr-info)]/20">
            <Icon size={13} />
          </div>
          <span className="text-[12px] font-semibold text-[var(--text-primary)]">{label}</span>
        </div>
        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[var(--clr-primary)]/15 text-cyan-700 dark:text-[var(--clr-primary)] border border-[var(--clr-primary)]/25 transition-all">
          {value}% • {descriptor}
        </span>
      </div>
      <input
        type="range"
        min={0}
        max={100}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-2 rounded-full appearance-none cursor-pointer mb-2 bg-[var(--border-medium)] accent-[var(--clr-primary)]"
        style={{
          background: `linear-gradient(to right, var(--clr-primary) ${value}%, var(--border-medium) ${value}%)`,
          outline: "none",
        }}
      />
      <div className="flex justify-between">
        <span className="text-[10px] font-semibold transition-colors" style={{ color: value < 50 ? "var(--clr-primary)" : "var(--text-muted)" }}>
          {leftLabel}
        </span>
        <span className="text-[10px] font-semibold transition-colors" style={{ color: value >= 50 ? "var(--clr-info)" : "var(--text-muted)" }}>
          {rightLabel}
        </span>
      </div>
    </div>
  );
}

function generatePreviewMessages(sliders, magicForm) {
  const name = magicForm?.nomeAgente?.trim() || "ZapAI";
  const { formality = 50, empathy = 50, objectivity = 50 } = sliders;
  const objetivo = magicForm?.objetivo || "BDR/SDR";

  let greeting = "";
  if (formality <= 25) {
    if (empathy >= 75) {
      greeting = `Opa! Tudo bem? Que bom falar com você! 😄 Sou a ${name}, assistente virtual. Em que posso te dar uma força hoje?`;
    } else if (empathy <= 30) {
      greeting = `E aí! Sou a ${name}. Em que posso te ajudar hoje?`;
    } else {
      greeting = `Oi! Tudo joia? Sou a ${name}, o que manda hoje? 😊`;
    }
  } else if (formality <= 50) {
    if (empathy >= 75) {
      greeting = `Oi! Tudo bem? Que prazer falar com você! Sou a ${name}, estou aqui para te ajudar com todo o carinho no que precisar.`;
    } else if (empathy <= 30) {
      greeting = `Olá! Sou a ${name}. Qual sua dúvida hoje?`;
    } else {
      greeting = `Oi! Tudo bem? 😊 Sou a ${name}, em que posso te ajudar hoje?`;
    }
  } else if (formality <= 75) {
    if (empathy >= 75) {
      greeting = `Olá! Tudo bem? Seja muito bem-vindo(a). Me chamo ${name} e será uma imensa satisfação auxiliá-lo(a) hoje!`;
    } else if (empathy <= 30) {
      greeting = `Olá. Sou ${name}, assistente virtual. Como posso auxiliá-lo?`;
    } else {
      greeting = `Olá! Sou ${name}, assistente virtual. Como posso auxiliá-lo hoje?`;
    }
  } else {
    if (empathy >= 75) {
      greeting = `Prezado(a), tenha um excelente dia! É uma honra recebê-lo(a). Me chamo ${name} e estou à sua inteira disposição. Como posso auxiliá-lo(a)?`;
    } else if (empathy <= 30) {
      greeting = `Prezado(a), saudações. Me chamo ${name}. Qual a sua demanda nesta ocasião?`;
    } else {
      greeting = `Prezado(a), saudações. Me chamo ${name}. Como posso auxiliá-lo(a) com excelência no dia de hoje?`;
    }
  }

  const userQuestion = "Quero saber o preço dos planos";

  let response = "";
  if (objectivity >= 75) {
    if (empathy >= 70) {
      response = "Com certeza! Nossos planos começam em R$ 69,90/mês, sem taxa de adesão ou fidelidade.";
    } else if (formality >= 75) {
      response = "Os planos corporativos iniciam-se em R$ 69,90 mensais, sem custos de adesão.";
    } else {
      response = "Claro! Temos planos a partir de R$ 69,90/mês.";
    }
  } else if (objectivity <= 35) {
    if (empathy >= 70) {
      response =
        "Com todo o prazer! Sei o quanto essa decisão é importante para o seu negócio. Nossos planos partem de R$ 69,90/mês e já incluem inteligência artificial ativa 24h, agendamentos automáticos e relatórios completos.";
    } else if (formality >= 75) {
      response =
        "Com grande satisfação apresento nossas opções. Dispomos de planos estruturados a partir de R$ 69,90 mensais, contemplando atendimento ininterrupto via IA, integração nativa ao WhatsApp e relatórios periódicos.";
    } else {
      response =
        "Com prazer! Nossos planos começam em R$ 69,90/mês e já acompanham o bot inteligente no WhatsApp, triagem automatizada e suporte para a sua equipe.";
    }
  } else {
    if (empathy >= 70) {
      response =
        "Com certeza, vai ser ótimo te explicar! Nossos planos partem de R$ 69,90/mês e contam com atendimento inteligente 24/7 sob medida para você.";
    } else if (formality >= 75) {
      response =
        "Com certeza. Os valores dos nossos planos iniciam-se em R$ 69,90 por mês, proporcionando automação integral e contínua para sua operação.";
    } else {
      response = "Claro! Temos planos a partir de R$ 69,90/mês com atendimento 24/7 e integrações inclusas.";
    }
  }

  if (objetivo.includes("Agendar")) {
    response +=
      formality > 60
        ? " Deseja que eu verifique os horários disponíveis em nossa agenda?"
        : " Quer que eu dê uma olhada nos horários vagos para agendarmos?";
  } else if (objetivo.includes("Vendas") || objetivo.includes("Fechar")) {
    response +=
      formality > 60
        ? " Posso encaminhar a proposta com condição promocional para contratação imediata?"
        : " Posso liberar uma condição especial exclusiva para você fechar agora?";
  } else if (objetivo.includes("BDR") || objetivo.includes("SDR") || objetivo.includes("Leads")) {
    response +=
      formality > 60
        ? " Teríamos disponibilidade para uma breve demonstração de 15 minutos com nosso especialista?"
        : " Que tal batermos um papo rápido de 10 minutos para você ver funcionando na prática?";
  } else if (objetivo.includes("Suporte")) {
    response +=
      formality > 60
        ? " Caso necessite de apoio técnico imediato, basta me informar os detalhes."
        : " Se precisar de alguma ajuda técnica, é só me falar!";
  } else {
    response +=
      formality > 60 ? " Em que mais posso esclarecer suas dúvidas?" : " Gostaria de ver mais detalhes sobre cada opção?";
  }

  return { greeting, userQuestion, response };
}

function AgentCard({ name, emoji, role, status }) {
  return (
    <div className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-4 flex flex-col items-center gap-3">
      <div className="relative">
        <div className="w-16 h-16 rounded-2xl flex items-center justify-center text-3xl bg-gradient-to-br from-[var(--clr-info)]/20 to-[var(--clr-primary)]/15 border border-[var(--clr-info)]/20">
          {emoji && emoji !== "🤖" && emoji !== "✨" ? emoji : <Bot size={30} className="text-teal-600 dark:text-teal-400" />}
        </div>
        <div
          className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 ${
            status === "active" ? "bg-[var(--clr-success)]" : "bg-[var(--text-muted)]"
          } border-[var(--bg-surface)]`}
        />
      </div>
      <div className="text-center">
        <p className="text-[var(--text-primary)] font-bold text-sm">{name}</p>
        <p className="text-[11px] text-[var(--text-muted)]">{role}</p>
      </div>
      <span
        className={`text-[9px] px-1.5 py-0.5 rounded font-bold uppercase ${
          status === "active" ? "bg-[var(--clr-success)] text-white" : "bg-[var(--clr-warning)] text-white"
        }`}
      >
        {status === "active" ? "Ativo" : "Pausado"}
      </span>
    </div>
  );
}

export default function AiSetup() {
  const { user, tenant, login, loading } = useContext(AuthContext);

  const [magicForm, setMagicForm] = useState({
    nomeAgente: tenant?.bot_name || "ZapAI",
    emojiAgente: tenant?.bot_emoji || "🤖",
    tipoNegocio: "Comércio e Serviços",
    nomeEmpresa: tenant?.clinic_name || "",
    whatsappContato: tenant?.clinic_phone || "",
    tomVoz: "Profissional e Empático",
    objetivo: "BDR/SDR",
    cep: "",
    logradouro: "",
    numero: "",
    complemento: "",
    bairro: "",
    cidade: "",
    uf: "",
    dias: "Segunda a Sexta",
    horaAbre: "08:00",
    horaFecha: "18:00",
    resumo: "",
  });

  const [sliders, setSliders] = useState(() => {
    try {
      const saved = tenant?.id ? localStorage.getItem(`ai_sliders_${tenant.id}`) : null;
      return saved ? JSON.parse(saved) : { formality: 65, empathy: 80, objectivity: 55 };
    } catch {
      return { formality: 65, empathy: 80, objectivity: 55 };
    }
  });

  const [templates, setTemplates] = useState(FALLBACK_TEMPLATES);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");

  useEffect(() => {
    apiFetch("/api/admin/prompt-templates")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (Array.isArray(data?.templates) && data.templates.length > 0) {
          setTemplates(data.templates);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (tenant) {
      setMagicForm((prev) => ({
        ...prev,
        nomeAgente: prev.nomeAgente && prev.nomeAgente !== "ZapAI" ? prev.nomeAgente : tenant.bot_name || "ZapAI",
        emojiAgente: prev.emojiAgente && prev.emojiAgente !== "🤖" ? prev.emojiAgente : tenant.bot_emoji || "🤖",
        nomeEmpresa: prev.nomeEmpresa || tenant.clinic_name || tenant.nome || "",
        whatsappContato: prev.whatsappContato || tenant.clinic_phone || "",
      }));
      if (tenant.id) {
        try {
          const saved = localStorage.getItem(`ai_sliders_${tenant.id}`);
          if (saved) setSliders(JSON.parse(saved));
        } catch {}
      }
    }
  }, [tenant]);

  useEffect(() => {
    if (tenant?.id) {
      try {
        localStorage.setItem(`ai_sliders_${tenant.id}`, JSON.stringify(sliders));
      } catch {}
    }
  }, [sliders, tenant?.id]);

  const [generating, setGenerating] = useState(false);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [savingPersonality, setSavingPersonality] = useState(false);
  const [personalitySaved, setPersonalitySaved] = useState(false);
  const [magicSuccess, setMagicSuccess] = useState(false);
  const [isReviewing, setIsReviewing] = useState(false);
  const [generatedPrompt, setGeneratedPrompt] = useState("");
  const [isEditingPrompt, setIsEditingPrompt] = useState(false);
  const [editingPromptText, setEditingPromptText] = useState("");
  const [erro, setErro] = useState("");
  const [activeSection, setActiveSection] = useState("personality");

  const buildToneBlock = () => {
    const formalityDesc = getSliderDescriptor("Formalidade", sliders.formality);
    const empathyDesc = getSliderDescriptor("Empatia", sliders.empathy);
    const objectivityDesc = getSliderDescriptor("Objetividade", sliders.objectivity);
    return `\n\n=== DIRETRIZES DE PERSONALIDADE & TOM ===\n- Nome do Atendente: ${magicForm.nomeAgente || "ZapAI"}\n- Objetivo Principal: ${magicForm.objetivo}\n- Nível de Formalidade (${sliders.formality}%): ${formalityDesc}\n- Nível de Empatia (${sliders.empathy}%): ${empathyDesc}\n- Nível de Objetividade (${sliders.objectivity}%): ${objectivityDesc}\nInstrução: Adote com fidelidade este perfil de comunicação em todas as mensagens com os clientes.`;
  };

  const handleSavePersonality = async () => {
    setSavingPersonality(true);
    setErro("");
    setPersonalitySaved(false);
    try {
      if (tenant?.id) {
        try {
          localStorage.setItem(`ai_sliders_${tenant.id}`, JSON.stringify(sliders));
        } catch {}
      }

      let basePrompt = tenant?.prompt_text || `Você é ${magicForm.nomeAgente || "ZapAI"}, atendente virtual oficial.`;
      basePrompt = basePrompt.replace(/\n\n=== DIRETRIZES DE PERSONALIDADE & TOM ===[\s\S]*?(?=\n\n===|$)/g, "").trim();

      const newPrompt = basePrompt + buildToneBlock();
      const botName = magicForm.nomeAgente ? magicForm.nomeAgente.trim() : tenant?.bot_name || "ZapAI";

      const res = await apiFetch("/api/admin/magic-setup/save", {
        method: "PUT",
        body: JSON.stringify({ prompt_text: newPrompt, bot_name: botName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao salvar");

      const updatedTenant = { ...tenant, prompt_text: newPrompt, bot_name: botName };
      login(getStoredAuthToken(), user, updatedTenant);

      setPersonalitySaved(true);
      setTimeout(() => setPersonalitySaved(false), 6000);
    } catch (err) {
      setErro(err.message || "Erro ao salvar personalidade.");
    } finally {
      setSavingPersonality(false);
    }
  };

  const previewDialogue = generatePreviewMessages(sliders, magicForm);

  const handleMagicSetup = async () => {
    if (!magicForm.resumo.trim()) {
      setErro("O campo de Resumo do Negócio é obrigatório.");
      return;
    }
    setGenerating(true);
    setErro("");
    setMagicSuccess(false);

    let finalEndereco = "";
    if (magicForm.logradouro) {
      finalEndereco = `${magicForm.logradouro}, ${magicForm.numero || "S/N"}`;
      if (magicForm.complemento) finalEndereco += ` (${magicForm.complemento})`;
      finalEndereco += ` - ${magicForm.bairro}, ${magicForm.cidade}/${magicForm.uf}, ${magicForm.cep}`;
    }

    const fullForm = {
      ...magicForm,
      sliders,
      endereco: finalEndereco,
      horarios: `${magicForm.dias}, das ${magicForm.horaAbre} às ${magicForm.horaFecha}`,
    };

    try {
      const res = await apiFetch("/api/admin/magic-setup", {
        method: "POST",
        body: JSON.stringify({ formSetup: fullForm }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setGeneratedPrompt(data.promptGerado);
      setIsReviewing(true);
    } catch (err) {
      setErro(err.message);
    } finally {
      setGenerating(false);
    }
  };

  const handleCepSearch = async (cepStr) => {
    const limpo = cepStr.replace(/\D/g, "");
    if (limpo.length !== 8) return;
    try {
      const res = await fetch(`https://viacep.com.br/ws/${limpo}/json/`);
      const data = await res.json();
      if (!data.erro) {
        setMagicForm((prev) => ({
          ...prev,
          cep: data.cep,
          logradouro: data.logradouro,
          bairro: data.bairro,
          cidade: data.localidade,
          uf: data.uf,
          numero: "",
        }));
      }
    } catch {}
  };

  const handleApplyTemplate = (tplId) => {
    setSelectedTemplateId(tplId);
    const tpl = templates.find((t) => t.id === tplId);
    if (!tpl) return;
    setGeneratedPrompt(tpl.content);
    setActiveSection("setup");
    setIsReviewing(true);
    setMagicSuccess(false);
  };

  const handleSavePrompt = async (textToSave, mode = "magic") => {
    setSavingPrompt(true);
    setErro("");
    try {
      let finalPrompt = textToSave;
      if (mode === "magic" && !finalPrompt.includes("=== DIRETRIZES DE PERSONALIDADE & TOM ===")) {
        finalPrompt = finalPrompt.trim() + buildToneBlock();
      }
      const payload = { prompt_text: finalPrompt };
      if (mode === "magic" && magicForm.nomeAgente) {
        payload.bot_name = magicForm.nomeAgente.trim();
      }
      const res = await apiFetch("/api/admin/magic-setup/save", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      const updatedTenant = {
        ...tenant,
        prompt_text: finalPrompt,
        ...(mode === "magic" && magicForm.nomeAgente ? { bot_name: magicForm.nomeAgente.trim() } : {}),
      };
      login(getStoredAuthToken(), user, updatedTenant);

      if (mode === "magic") {
        setIsReviewing(false);
        setMagicSuccess(true);
        setTimeout(() => setMagicSuccess(false), 7000);
      } else {
        setIsEditingPrompt(false);
      }
    } catch (err) {
      setErro(err.message);
    } finally {
      setSavingPrompt(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6 lg:p-8 space-y-6 max-w-6xl animate-pulse">
        <div className="h-8 bg-[var(--bg-surface-active)] rounded-xl w-64" />
        <div className="h-4 bg-[var(--bg-surface-active)] rounded-lg w-96" />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-6">
          <div className="h-36 bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl" />
        </div>
        <div className="h-72 bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl" />
      </div>
    );
  }

  if (!user) return null;

  return (
    <div className="p-6 lg:p-8 space-y-6 max-w-6xl">
      {/* ── Header ── */}
      <header>
        <div className="flex items-center gap-2 mb-2">
          <span className="w-2 h-2 rounded-full bg-[var(--clr-primary)] animate-pulse" />
          <span className="text-[11px] font-bold uppercase tracking-widest text-cyan-700 dark:text-[var(--clr-primary)]">
            Gerenciamento de Atendentes
          </span>
        </div>
        <h1 className="font-display text-2xl lg:text-3xl font-black text-[var(--text-primary)] mb-1">
          Atendentes & Personalidade
        </h1>
        <p className="text-sm text-[var(--text-secondary)]">
          Configure a personalidade, tom de voz e comportamento do seu atendente virtual
        </p>
      </header>

      {erro && (
        <div role="alert" className="p-4 rounded-xl text-sm border flex items-center gap-2 bg-[var(--clr-danger)]/10 border-[var(--clr-danger)]/20 text-[var(--clr-danger)]">
          <X size={14} className="shrink-0" />
          <span>{erro}</span>
        </div>
      )}

      {/* ── Agent Card + Templates por Nicho ── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        <div className="lg:col-span-3">
          <p className="text-[11px] font-bold uppercase tracking-widest mb-2.5 text-[var(--text-muted)]">
            Atendente Principal
          </p>
          <AgentCard name={tenant?.bot_name || "Assistente"} emoji={tenant?.bot_emoji || "✨"} role="Atendente Principal" status="active" />
        </div>

        <div className="lg:col-span-9 flex flex-col">
          <p className="text-[11px] font-bold uppercase tracking-widest mb-2.5 text-[var(--text-muted)] flex items-center gap-1.5">
            <FileCode2 size={13} className="text-teal-600 dark:text-teal-400" />
            Templates Prontos por Nicho (1 clique)
          </p>
          <div className="flex-1 bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-4 flex flex-col justify-between gap-3">
            <p className="text-xs text-[var(--text-secondary)]">
              Comece rápido aplicando um roteiro pré-treinado para o seu segmento e personalize os valores depois:
            </p>
            <div className="flex flex-wrap gap-2">
              {templates.slice(0, 12).map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => handleApplyTemplate(tpl.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                    selectedTemplateId === tpl.id
                      ? "bg-teal-600 text-white border-teal-600 shadow-xs"
                      : "bg-[var(--bg-base)] text-[var(--text-primary)] border-[var(--border-medium)] hover:border-teal-500/60"
                  }`}
                >
                  {tpl.title}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ── Section Tabs ── */}
      <div className="flex flex-wrap gap-1 p-1 rounded-xl bg-[var(--bg-surface-active)] border border-[var(--border-subtle)] w-full sm:w-fit">
        {[
          { id: "personality", label: "Personalidade & Tom de Voz" },
          { id: "setup", label: "Configuração por IA" },
          { id: "prompt", label: "Diretrizes Avançadas" },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveSection(tab.id)}
            className={`flex-1 sm:flex-none px-4 py-2 text-[12px] font-semibold rounded-lg transition-all whitespace-nowrap ${
              activeSection === tab.id ? "bg-[var(--clr-primary)] text-white shadow-md" : "text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* ── Personality Sliders ── */}
      {activeSection === "personality" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 animate-fade-scale">
          <div className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-6 space-y-4">
            <div className="flex items-center gap-3 mb-2">
              <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-gradient-to-br from-[var(--clr-info)] to-[var(--clr-primary)]">
                <User size={18} className="text-white" />
              </div>
              <div>
                <h2 className="text-[var(--text-primary)] font-bold text-base">Personalidade do Atendente</h2>
                <p className="text-[11px] text-[var(--text-muted)]">Ajuste o perfil de comunicação</p>
              </div>
            </div>

            <ToneSlider label="Formalidade" leftLabel="Descontraído" rightLabel="Formal" value={sliders.formality} onChange={(v) => setSliders((s) => ({ ...s, formality: v }))} icon={MessageSquare} />
            <ToneSlider label="Empatia" leftLabel="Objetivo" rightLabel="Empático" value={sliders.empathy} onChange={(v) => setSliders((s) => ({ ...s, empathy: v }))} icon={Smile} />
            <ToneSlider label="Objetividade" leftLabel="Detalhado" rightLabel="Direto" value={sliders.objectivity} onChange={(v) => setSliders((s) => ({ ...s, objectivity: v }))} icon={Target} />

            <div className="pt-2">
              <Field label="Objetivo Principal">
                <select
                  value={magicForm.objetivo}
                  onChange={(e) => setMagicForm({ ...magicForm, objetivo: e.target.value })}
                  className="input-premium appearance-none bg-[var(--bg-surface-active)]"
                >
                  <option value="Atendimento Geral e Triagem" className="bg-[var(--bg-surface)]">Atendimento Geral e Triagem</option>
                  <option value="Agendar Horários e Consultas" className="bg-[var(--bg-surface)]">Agendar Horários e Consultas</option>
                  <option value="BDR/SDR" className="bg-[var(--bg-surface)]">Qualificar Leads e Agendar Reuniões</option>
                  <option value="Anotar Pedidos (Vendas)" className="bg-[var(--bg-surface)]">Anotar Pedidos (Delivery/Lojas)</option>
                  <option value="Suporte Tecnico" className="bg-[var(--bg-surface)]">Suporte Técnico e Resolução</option>
                  <option value="Fechar Vendas" className="bg-[var(--bg-surface)]">Fechar Vendas (Foco em Conversão)</option>
                  <option value="Pesquisa de Satisfacao" className="bg-[var(--bg-surface)]">Pós-Venda e Pesquisa de Satisfação</option>
                </select>
              </Field>
            </div>

            <div className="flex items-center gap-3 pt-2">
              <Field label="Nome do Atendente">
                <input
                  type="text"
                  placeholder="Ex: Beatriz"
                  value={magicForm.nomeAgente}
                  onChange={(e) => setMagicForm({ ...magicForm, nomeAgente: e.target.value })}
                  className="input-premium"
                />
              </Field>
            </div>

            <div className="flex flex-col sm:flex-row gap-2 pt-3">
              <button
                type="button"
                onClick={handleSavePersonality}
                disabled={savingPersonality}
                className="btn-primary flex-1 flex items-center justify-center gap-2 text-sm shadow-md transition-all hover:scale-[1.01] disabled:opacity-50"
              >
                <Save size={15} />
                {savingPersonality ? "Salvando..." : "Salvar Personalidade"}
              </button>
              <button
                type="button"
                onClick={() => setActiveSection("setup")}
                className="btn-outline flex items-center justify-center gap-2 text-sm"
              >
                <Sparkles size={15} />
                Configurar com IA
              </button>
            </div>

            {personalitySaved && (
              <div role="status" className="p-3.5 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs font-semibold bg-[var(--clr-success)]/10 border border-[var(--clr-success)]/25 text-emerald-700 dark:text-[var(--clr-success)] animate-fade-in">
                <span className="flex items-center gap-2">
                  <CheckCircle size={15} />
                  Personalidade salva com sucesso!
                </span>
                <Link to="/painel/test" className="inline-flex items-center gap-1 underline font-bold">
                  Testar no Simulador <ArrowRight size={12} />
                </Link>
              </div>
            )}
          </div>

          {/* Preview card */}
          <div className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-6 flex flex-col">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-[var(--text-primary)] font-bold text-sm">Pré-visualização do Atendente</h3>
                <p className="text-[11px] text-[var(--text-muted)]">Respostas simuladas em tempo real</p>
              </div>
              <span className="flex items-center gap-1.5 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Tempo Real
              </span>
            </div>

            <div className="flex-1 rounded-xl p-4 space-y-3 overflow-hidden bg-[var(--bg-surface-active)] border border-[var(--border-subtle)]">
              <div className="flex items-center gap-2 pb-3 border-b border-[var(--border-subtle)]">
                <div className="w-8 h-8 rounded-full flex items-center justify-center text-lg bg-gradient-to-br from-[var(--clr-info)]/30 to-[var(--clr-primary)]/20">
                  {tenant?.bot_emoji || "🤖"}
                </div>
                <div>
                  <p className="text-[var(--text-primary)] font-semibold text-[12px]">{magicForm.nomeAgente || "Beatriz"}</p>
                  <p className="text-[10px] text-emerald-700 dark:text-[var(--clr-success)]">● Online agora</p>
                </div>
              </div>

              <div className="flex justify-start">
                <div className="max-w-[85%] rounded-2xl rounded-tl-sm px-3.5 py-2.5 text-[12px] bg-[var(--bg-surface-hover)] border border-[var(--border-medium)] text-[var(--text-primary)] leading-relaxed transition-all shadow-sm">
                  {previewDialogue.greeting}
                </div>
              </div>
              <div className="flex justify-end">
                <div className="max-w-[80%] rounded-2xl rounded-tr-sm px-3.5 py-2 text-[12px] text-white bg-teal-600 shadow-sm font-medium">
                  {previewDialogue.userQuestion}
                </div>
              </div>
              <div className="flex justify-start">
                <div className="max-w-[85%] rounded-2xl rounded-tl-sm px-3.5 py-2.5 text-[12px] bg-[var(--bg-surface-hover)] border border-[var(--border-medium)] text-[var(--text-primary)] leading-relaxed transition-all shadow-sm">
                  {previewDialogue.response}
                </div>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-3 gap-2 text-center">
              <div className="bg-[var(--bg-surface-hover)] rounded-xl py-2 px-1 border border-[var(--border-subtle)]">
                <p className="text-[var(--text-primary)] font-black text-sm font-display">{sliders.formality}%</p>
                <p className="text-[9px] font-semibold text-[var(--text-muted)]">Formalidade</p>
                <p className="text-[8px] text-cyan-700 dark:text-[var(--clr-primary)] font-medium truncate mt-0.5">{getSliderDescriptor("Formalidade", sliders.formality)}</p>
              </div>
              <div className="bg-[var(--bg-surface-hover)] rounded-xl py-2 px-1 border border-[var(--border-subtle)]">
                <p className="text-[var(--text-primary)] font-black text-sm font-display">{sliders.empathy}%</p>
                <p className="text-[9px] font-semibold text-[var(--text-muted)]">Empatia</p>
                <p className="text-[8px] text-violet-700 dark:text-[var(--clr-info)] font-medium truncate mt-0.5">{getSliderDescriptor("Empatia", sliders.empathy)}</p>
              </div>
              <div className="bg-[var(--bg-surface-hover)] rounded-xl py-2 px-1 border border-[var(--border-subtle)]">
                <p className="text-[var(--text-primary)] font-black text-sm font-display">{sliders.objectivity}%</p>
                <p className="text-[9px] font-semibold text-[var(--text-muted)]">Objetividade</p>
                <p className="text-[8px] text-emerald-700 dark:text-emerald-400 font-medium truncate mt-0.5">{getSliderDescriptor("Objetividade", sliders.objectivity)}</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Magic Setup ── */}
      {activeSection === "setup" && (
        <div className="bg-[var(--bg-surface)] border border-[var(--clr-success)]/30 rounded-2xl p-6 space-y-5 animate-fade-scale">
          <div className="flex items-center gap-3">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center shadow-lg"
              style={{ background: "linear-gradient(135deg, #06d6a0, #22d3ee)", boxShadow: "0 0 20px rgba(6,214,160,0.3)" }}
            >
              <Sparkles size={20} className="text-white" />
            </div>
            <div>
              <h2 className="text-[var(--text-primary)] font-bold text-base">Configuração Inteligente</h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Descreva seu negócio e a IA criará a personalidade ideal para seu atendente
              </p>
            </div>
          </div>

          {magicSuccess && (
            <div role="status" className="p-4 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs font-semibold bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300 animate-fade-in">
              <span className="flex items-center gap-2">
                <CheckCircle size={15} />
                Diretrizes aplicadas ao seu atendente! Agora você já pode conversar no Simulador.
              </span>
              <Link to="/painel/test" className="inline-flex items-center gap-1 font-bold underline">
                Testar no Simulador <ArrowRight size={13} />
              </Link>
            </div>
          )}

          {!isReviewing ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <Field label="Nome do Atendente">
                  <input
                    type="text"
                    placeholder="Ex: Beatriz"
                    value={magicForm.nomeAgente}
                    onChange={(e) => setMagicForm({ ...magicForm, nomeAgente: e.target.value })}
                    className="input-premium"
                  />
                </Field>
                <Field label="Tom de Voz">
                  <select
                    value={magicForm.tomVoz}
                    onChange={(e) => setMagicForm({ ...magicForm, tomVoz: e.target.value })}
                    className="input-premium appearance-none"
                  >
                    <option className="bg-[var(--bg-surface)]">Profissional e Empático</option>
                    <option className="bg-[var(--bg-surface)]">Profissional e Corporativo</option>
                    <option className="bg-[var(--bg-surface)]">Descontraído e Ágil</option>
                    <option className="bg-[var(--bg-surface)]">Acolhedor e Amigável</option>
                    <option className="bg-[var(--bg-surface)]">Direto e Objetivo</option>
                    <option className="bg-[var(--bg-surface)]">Sofisticado e Premium</option>
                    <option className="bg-[var(--bg-surface)]">Entusiástico e Vendedor</option>
                  </select>
                </Field>
                <Field label="Objetivo Principal">
                  <select
                    value={magicForm.objetivo}
                    onChange={(e) => setMagicForm({ ...magicForm, objetivo: e.target.value })}
                    className="input-premium appearance-none"
                  >
                    <option className="bg-[var(--bg-surface)]">Atendimento Geral e Triagem</option>
                    <option className="bg-[var(--bg-surface)]">Agendar Horários e Consultas</option>
                    <option value="BDR/SDR" className="bg-[var(--bg-surface)]">BDR/SDR (Qualificar e Agendar)</option>
                    <option className="bg-[var(--bg-surface)]">Anotar Pedidos (Vendas)</option>
                    <option className="bg-[var(--bg-surface)]">Suporte Técnico</option>
                    <option className="bg-[var(--bg-surface)]">Fechar Vendas</option>
                    <option className="bg-[var(--bg-surface)]">Pesquisa de Satisfação</option>
                  </select>
                </Field>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Field label="Endereço do Negócio">
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        placeholder="CEP"
                        maxLength={9}
                        value={magicForm.cep}
                        onChange={(e) => {
                          setMagicForm({ ...magicForm, cep: e.target.value });
                          handleCepSearch(e.target.value);
                        }}
                        className="input-premium w-1/3"
                      />
                      <input
                        type="text"
                        placeholder="Rua / Avenida"
                        value={magicForm.logradouro}
                        onChange={(e) => setMagicForm({ ...magicForm, logradouro: e.target.value })}
                        className="input-premium w-2/3"
                      />
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        placeholder="Número"
                        value={magicForm.numero}
                        onChange={(e) => setMagicForm({ ...magicForm, numero: e.target.value })}
                        className="input-premium w-1/3"
                      />
                      <input
                        type="text"
                        placeholder="Complemento"
                        value={magicForm.complemento}
                        onChange={(e) => setMagicForm({ ...magicForm, complemento: e.target.value })}
                        className="input-premium w-2/3"
                      />
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        placeholder="Cidade"
                        value={magicForm.cidade}
                        onChange={(e) => setMagicForm({ ...magicForm, cidade: e.target.value })}
                        className="input-premium flex-1"
                      />
                      <input
                        type="text"
                        placeholder="UF"
                        value={magicForm.uf}
                        onChange={(e) => setMagicForm({ ...magicForm, uf: e.target.value })}
                        className="input-premium w-16 text-center"
                      />
                    </div>
                  </div>
                </Field>

                <Field label="Horário de Funcionamento">
                  <div className="space-y-2">
                    <select
                      value={magicForm.dias}
                      onChange={(e) => setMagicForm({ ...magicForm, dias: e.target.value })}
                      className="input-premium appearance-none"
                    >
                      <option className="bg-[var(--bg-surface)]">Segunda a Sexta</option>
                      <option className="bg-[var(--bg-surface)]">Segunda a Sábado</option>
                      <option className="bg-[var(--bg-surface)]">Todos os dias</option>
                    </select>
                    <div className="flex items-center gap-2">
                      <Clock size={13} className="shrink-0 text-[var(--text-muted)]" />
                      <input
                        type="time"
                        value={magicForm.horaAbre}
                        onChange={(e) => setMagicForm({ ...magicForm, horaAbre: e.target.value })}
                        className="input-premium"
                      />
                      <span className="text-sm text-[var(--text-muted)]">às</span>
                      <input
                        type="time"
                        value={magicForm.horaFecha}
                        onChange={(e) => setMagicForm({ ...magicForm, horaFecha: e.target.value })}
                        className="input-premium"
                      />
                    </div>
                  </div>
                </Field>
              </div>

              <Field
                label="Resumo do Negócio e Serviços *"
                hint="Descreva o que você vende, preços principais, diferenciais e regras importantes"
              >
                <textarea
                  value={magicForm.resumo}
                  onChange={(e) => setMagicForm({ ...magicForm, resumo: e.target.value })}
                  placeholder="Ex: Somos uma clínica odontológica. Realizamos clareamento dental (R$500), limpeza (R$150). Exigimos agendamento prévio. Não aceitamos convênio..."
                  rows={4}
                  className="input-premium resize-y min-h-[100px]"
                />
              </Field>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleMagicSetup}
                  disabled={generating || !magicForm.resumo.trim()}
                  className="btn-primary flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ background: "linear-gradient(135deg, #06d6a0, #22d3ee)" }}
                >
                  <Sparkles size={16} />
                  {generating ? "Gerando Personalidade..." : "Sintetizar Personalidade"}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 animate-fade-scale">
              <div className="p-4 rounded-xl flex items-start justify-between gap-3 bg-[var(--clr-primary)]/10 border border-[var(--clr-primary)]/20">
                <p className="text-[13px] text-cyan-800 dark:text-[var(--clr-primary)] font-medium">
                  ✨ Revise a personalidade gerada abaixo. Edite se necessário e confirme para aplicar ao seu atendente.
                </p>
                <button
                  type="button"
                  aria-label="Fechar revisão"
                  onClick={() => setIsReviewing(false)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                >
                  <X size={16} />
                </button>
              </div>
              <textarea
                value={generatedPrompt}
                onChange={(e) => setGeneratedPrompt(e.target.value)}
                rows={12}
                className="input-premium resize-y min-h-[200px] font-mono text-[12px] leading-relaxed"
              />
              <div className="flex justify-end gap-3">
                <button type="button" onClick={() => setIsReviewing(false)} className="btn-ghost">
                  Voltar
                </button>
                <button
                  type="button"
                  onClick={() => handleSavePrompt(generatedPrompt, "magic")}
                  disabled={savingPrompt}
                  className="btn-primary flex items-center gap-2 disabled:opacity-50"
                >
                  <Save size={15} />
                  {savingPrompt ? "Salvando..." : "Aplicar Personalidade"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Advanced Prompt ── */}
      {activeSection === "prompt" && (
        <div className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-6 space-y-4 animate-fade-scale">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl flex items-center justify-center bg-gradient-to-br from-[var(--clr-primary)] to-[var(--clr-primary-hover)]">
              <Edit2 size={18} className="text-white" />
            </div>
            <div>
              <h2 className="text-[var(--text-primary)] font-bold text-base">Diretrizes Avançadas</h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Estas são as regras mestras que seu atendente segue em todas as conversas
              </p>
            </div>
          </div>

          {!isEditingPrompt ? (
            <div className="space-y-3">
              <div className="w-full rounded-xl px-5 py-4 text-[12px] border font-mono whitespace-pre-wrap max-h-[400px] overflow-y-auto leading-relaxed bg-[var(--bg-surface-active)] border-[var(--border-medium)] text-[var(--text-secondary)]">
                {tenant?.prompt_text ||
                  "Seu atendente ainda não possui diretrizes definidas.\n\nUtilize a aba 'Configuração por IA' para gerar automaticamente ou edite manualmente."}
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsEditingPrompt(true);
                  setEditingPromptText(tenant?.prompt_text || "");
                }}
                className="btn-outline flex items-center gap-2 text-sm"
              >
                <Edit2 size={14} />
                Editar Diretrizes Manualmente
              </button>
            </div>
          ) : (
            <div className="space-y-4 animate-fade-scale">
              <textarea
                value={editingPromptText}
                onChange={(e) => setEditingPromptText(e.target.value)}
                rows={15}
                className="input-premium resize-y min-h-[200px] font-mono text-[12px] leading-relaxed"
              />
              <div className="flex justify-end gap-3">
                <button type="button" onClick={() => setIsEditingPrompt(false)} className="btn-ghost">
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={() => handleSavePrompt(editingPromptText, "manual")}
                  disabled={savingPrompt}
                  className="btn-primary flex items-center gap-2 disabled:opacity-50"
                >
                  <Save size={15} />
                  {savingPrompt ? "Salvando..." : "Salvar Diretrizes"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
