import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { apiFetch } from "../api";
import {
  Building2, Users, CheckCircle, XCircle, Clock, Wifi, WifiOff,
  RefreshCw, ChevronDown, ChevronUp, ArrowLeft, Search, Filter,
  Edit3, Save, ShieldAlert, Zap
} from "lucide-react";

const STATUS_STYLES = {
  trial:     { bg: "rgba(245,158,11,0.12)", border: "rgba(245,158,11,0.3)",  text: "#d97706", label: "Trial",     icon: Clock },
  active:    { bg: "rgba(16,185,129,0.12)", border: "rgba(16,185,129,0.3)",  text: "#059669", label: "Ativo",     icon: CheckCircle },
  ativo:     { bg: "rgba(16,185,129,0.12)", border: "rgba(16,185,129,0.3)",  text: "#059669", label: "Ativo",     icon: CheckCircle },
  paused:    { bg: "rgba(100,116,139,0.12)", border: "rgba(100,116,139,0.3)", text: "#64748b", label: "Pausado",   icon: XCircle },
  pausado:   { bg: "rgba(100,116,139,0.12)", border: "rgba(100,116,139,0.3)", text: "#64748b", label: "Pausado",   icon: XCircle },
  cancelled: { bg: "rgba(239,68,68,0.12)",  border: "rgba(239,68,68,0.3)",   text: "#dc2626", label: "Cancelado", icon: XCircle },
  cancelado: { bg: "rgba(239,68,68,0.12)",  border: "rgba(239,68,68,0.3)",   text: "#dc2626", label: "Cancelado", icon: XCircle },
};

const NICHOS = [
  { value: "dental",        label: "🦷 Clínica Odontológica" },
  { value: "imobiliaria",   label: "🏠 Imobiliária" },
  { value: "academia",      label: "💪 Academia / Fitness" },
  { value: "petshop",       label: "🐾 Petshop / Veterinária" },
  { value: "restaurante",   label: "🍽️ Restaurante / Bar" },
  { value: "salao",         label: "💇 Salão de Beleza" },
  { value: "psicologia",    label: "🧠 Psicologia / Saúde Mental" },
  { value: "veterinaria",   label: "🐶 Clínica Veterinária" },
  { value: "estetica",      label: "✨ Clínica Estética" },
  { value: "contabilidade", label: "📊 Escritório de Contabilidade" },
  { value: "educacao",      label: "🎓 Escola / Cursos" },
  { value: "ti",            label: "💻 Empresa de TI" },
  { value: "eventos",       label: "🎊 Eventos / Cerimonial" },
  { value: "construcao",    label: "🏗️ Construtora / Reformas" },
  { value: "geral",         label: "🤖 Outro negócio" },
];

function AdminInput({ label, children }) {
  return (
    <div>
      <label className="block text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-1.5">
        {label}
      </label>
      {children}
    </div>
  );
}

function StyledInput({ value, onChange, placeholder, type = "text", mono = false }) {
  return (
    <input
      type={type}
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      className={`input-premium px-3 py-2.5 text-sm ${mono ? "font-mono" : ""}`}
    />
  );
}

function StyledSelect({ value, onChange, options }) {
  return (
    <select
      value={value}
      onChange={onChange}
      className="input-premium px-3 py-2.5 text-sm cursor-pointer"
    >
      {options.map(({ value: v, label: l }) => (
        <option key={v} value={v} className="bg-[var(--bg-surface)] text-[var(--text-primary)]">{l}</option>
      ))}
    </select>
  );
}

function TenantCard({ tenant, onUpdate }) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    nome:            tenant.nome            ?? "",
    nicho:           tenant.nicho           ?? "",
    plan:            tenant.plan            ?? "starter",
    max_leads:       tenant.max_leads       ?? "",
    trial_ends_at:   tenant.trial_ends_at ? new Date(tenant.trial_ends_at).toISOString().split("T")[0] : "",
    status:          tenant.status,
    phone_number_id: tenant.phone_number_id ?? "",
    wa_access_token: "",
    bot_name:        tenant.bot_name,
    clinic_phone:    tenant.clinic_phone    ?? "",
    prompt_text:     tenant.prompt_text     ?? "",
  });

  const update = (f) => (e) => setForm((p) => ({ ...p, [f]: e.target.value }));
  const [saveError, setSaveError] = useState("");

  const salvar = async () => {
    setSaving(true);
    setSaveError("");
    try {
      const body = { ...form };
      if (!body.wa_access_token) delete body.wa_access_token;
      if (body.max_leads === "" || body.max_leads === null) {
        body.max_leads = null;
      } else {
        body.max_leads = Number(body.max_leads);
      }
      if (!body.phone_number_id) body.phone_number_id = null;
      if (!body.trial_ends_at) body.trial_ends_at = null;
      if (body.status === "active") body.status = "ativo";
      if (body.status === "paused") body.status = "pausado";
      if (body.status === "cancelled") body.status = "cancelado";

      const res = await apiFetch(`/api/admin/tenants/${tenant.id}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erro ao salvar alterações do tenant.");
      onUpdate(data);
      setEditing(false);
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const temWhats = !!tenant.phone_number_id;
  const statusCfg = STATUS_STYLES[tenant.status] ?? STATUS_STYLES.pausado;
  const StatusIcon = statusCfg.icon;

  return (
    <div
      className={`rounded-2xl overflow-hidden transition-all duration-200 bg-[var(--bg-surface)] border ${
        expanded ? "border-[var(--clr-primary)]/40 shadow-sm" : "border-[var(--border-medium)]"
      }`}
    >
      <div
        className="flex items-center gap-4 px-5 py-4 cursor-pointer select-none hover:bg-[var(--bg-surface-hover)] transition-colors"
        onClick={() => {
          setExpanded(!expanded);
          if (expanded) setEditing(false);
        }}
      >
        <div className="w-11 h-11 rounded-xl bg-[var(--bg-surface-active)] flex items-center justify-center text-xl shrink-0 border border-[var(--border-subtle)]">
          {tenant.bot_emoji ?? "🤖"}
        </div>

        <div className="flex-1 min-w-0">
          <p className="font-bold text-[var(--text-primary)] text-sm truncate">{tenant.nome}</p>
          <p className="text-[var(--text-muted)] text-xs truncate">
            {tenant.nicho} · {tenant.totalContatos ?? 0} contatos
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
          {temWhats ? (
            <span className="flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400 font-semibold">
              <Wifi size={12} /> WhatsApp
            </span>
          ) : (
            <span className="flex items-center gap-1 text-xs text-[var(--text-muted)]">
              <WifiOff size={12} /> Sem número
            </span>
          )}
          <span
            className="flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-full border"
            style={{ background: statusCfg.bg, borderColor: statusCfg.border, color: statusCfg.text }}
          >
            <StatusIcon size={10} /> {statusCfg.label}
          </span>
          {expanded ? <ChevronUp size={16} className="text-[var(--text-muted)]" /> : <ChevronDown size={16} className="text-[var(--text-muted)]" />}
        </div>
      </div>

      {expanded && (
        <div className="px-5 pb-5 space-y-5 border-t border-[var(--border-subtle)]">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-4">
            {[
              { label: "Plano",      value: `${tenant.plan || "starter"} (${tenant.max_leads || 150} leads)` },
              { label: "Bot",        value: `${tenant.bot_emoji} ${tenant.bot_name}` },
              { label: "Trial até",  value: tenant.trial_ends_at ? new Date(tenant.trial_ends_at).toLocaleDateString("pt-BR") : "—" },
              { label: "Criado em",  value: new Date(tenant.created_at).toLocaleDateString("pt-BR") },
            ].map(({ label, value }) => (
              <div key={label} className="rounded-xl px-3 py-2.5 border bg-[var(--bg-base)] border-[var(--border-subtle)]">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)] mb-1">{label}</p>
                <p className="text-[var(--text-primary)] text-sm font-semibold truncate">{value}</p>
              </div>
            ))}
          </div>

          {editing ? (
            <div className="space-y-4">
              {saveError && (
                <div role="alert" className="p-3 rounded-xl text-xs flex items-center gap-2 bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400">
                  <ShieldAlert size={14} className="shrink-0" />
                  <span>{saveError}</span>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <AdminInput label="Nome do Negócio">
                  <StyledInput value={form.nome} onChange={update("nome")} />
                </AdminInput>
                <AdminInput label="Nicho">
                  <StyledSelect value={form.nicho} onChange={update("nicho")} options={NICHOS} />
                </AdminInput>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <AdminInput label="Plano">
                  <StyledSelect
                    value={form.plan}
                    onChange={update("plan")}
                    options={[
                      { value: "starter", label: "Starter (150 leads)" },
                      { value: "basic", label: "Basic (150 leads)" },
                      { value: "growth", label: "Growth (300 leads)" },
                      { value: "pro", label: "Profissional (500 leads)" },
                      { value: "enterprise", label: "Enterprise (500+ leads)" },
                    ]}
                  />
                </AdminInput>
                <AdminInput label="Limite de Leads">
                  <StyledInput type="number" value={form.max_leads} onChange={update("max_leads")} placeholder="Auto por plano" mono />
                </AdminInput>
                <AdminInput label="Status">
                  <StyledSelect
                    value={form.status === "active" ? "ativo" : form.status === "paused" ? "pausado" : form.status === "cancelled" ? "cancelado" : form.status}
                    onChange={update("status")}
                    options={[
                      { value: "ativo", label: "Ativo" },
                      { value: "trial", label: "Período Trial" },
                      { value: "pausado", label: "Pausado" },
                      { value: "cancelado", label: "Cancelado" },
                    ]}
                  />
                </AdminInput>
                <AdminInput label="Data Fim Trial">
                  <input
                    type="date"
                    value={form.trial_ends_at}
                    onChange={update("trial_ends_at")}
                    className="input-premium px-3 py-2.5 text-sm [color-scheme:light] dark:[color-scheme:dark]"
                  />
                </AdminInput>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <AdminInput label="Nome do Bot">
                  <StyledInput value={form.bot_name} onChange={update("bot_name")} />
                </AdminInput>
                <AdminInput label="Telefone de Contato">
                  <StyledInput value={form.clinic_phone} onChange={update("clinic_phone")} mono />
                </AdminInput>
              </div>

              <AdminInput label="Phone Number ID (Meta API)">
                <StyledInput value={form.phone_number_id} onChange={update("phone_number_id")} placeholder="123456789" mono />
              </AdminInput>

              <AdminInput label="WhatsApp Access Token (deixe vazio para manter)">
                <StyledInput type="password" value={form.wa_access_token} onChange={update("wa_access_token")} placeholder="EAAxxxx..." mono />
              </AdminInput>

              <AdminInput label="Prompt Personalizado (Regras · Tom · Preços)">
                <textarea
                  value={form.prompt_text}
                  onChange={update("prompt_text")}
                  rows={5}
                  placeholder="Você é um assistente da clínica..."
                  className="input-premium px-3 py-2.5 text-xs font-mono resize-y"
                />
              </AdminInput>

              <div className="flex gap-3 pt-1">
                <button
                  type="button"
                  onClick={salvar}
                  disabled={saving}
                  className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl font-bold text-sm transition-all disabled:opacity-50 btn-primary"
                >
                  <Save size={14} />
                  {saving ? "Salvando..." : "Salvar alterações"}
                </button>
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="btn-outline px-5 py-2.5 text-sm"
                >
                  Cancelar
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold text-indigo-700 dark:text-indigo-300 bg-indigo-500/10 hover:bg-indigo-500/15 transition-all border border-indigo-500/25"
            >
              <Edit3 size={14} />
              Editar configurações
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default function Admin() {
  const navigate = useNavigate();
  const [tenants, setTenants] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("todos");

  const carregar = async () => {
    setLoading(true);
    try {
      const res = await apiFetch("/api/admin/tenants");
      const data = await res.json();
      setTenants(Array.isArray(data) ? data : []);
    } catch {
      setTenants([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    carregar();
  }, []);

  const atualizar = (updated) => {
    setTenants((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
  };

  const filtrados = tenants.filter((t) => {
    const matchSearch = t.nome.toLowerCase().includes(search.toLowerCase()) || t.nicho.toLowerCase().includes(search.toLowerCase());
    const matchFilter = filter === "todos" || t.status === filter;
    return matchSearch && matchFilter;
  });

  const stats = {
    total:  tenants.length,
    ativos: tenants.filter((t) => t.status === "ativo").length,
    trial:  tenants.filter((t) => t.status === "trial").length,
    semNum: tenants.filter((t) => !t.phone_number_id).length,
  };

  const statCards = [
    { label: "Total",        value: stats.total,  icon: Users,       gradient: "from-indigo-500 to-violet-600" },
    { label: "Ativos",       value: stats.ativos, icon: CheckCircle, gradient: "from-emerald-500 to-teal-500"  },
    { label: "Trial",        value: stats.trial,  icon: Clock,       gradient: "from-amber-500 to-orange-500"  },
    { label: "Sem WhatsApp", value: stats.semNum, icon: WifiOff,     gradient: "from-rose-500 to-pink-600"     },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg-base)] text-[var(--text-primary)]">
      <div className="p-6 lg:p-8 space-y-7 max-w-5xl mx-auto">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => navigate("/painel")}
              aria-label="Voltar ao Painel"
              className="w-10 h-10 flex items-center justify-center rounded-xl transition-all border bg-[var(--bg-surface)] border-[var(--border-medium)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              title="Voltar ao Painel"
            >
              <ArrowLeft size={18} />
            </button>

            <div>
              <div className="flex items-center gap-2 mb-0.5">
                <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-violet-500 to-fuchsia-600 flex items-center justify-center shadow-lg shadow-violet-500/20">
                  <ShieldAlert size={16} className="text-white" />
                </div>
                <h1 className="font-display text-2xl font-black text-[var(--text-primary)]">Painel Admin</h1>
              </div>
              <p className="text-[var(--text-secondary)] text-sm ml-10">Gerencie todos os clientes da plataforma</p>
            </div>
          </div>

          <button
            type="button"
            onClick={carregar}
            className="btn-outline flex items-center gap-2 px-4 py-2 text-sm"
          >
            <RefreshCw size={14} />
            Atualizar
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {statCards.map(({ label, value, icon: Icon, gradient }) => (
            <div key={label} className="bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-4 relative overflow-hidden group">
              <div className={`w-9 h-9 rounded-xl bg-gradient-to-br ${gradient} flex items-center justify-center text-white mb-3 group-hover:scale-110 transition-transform shadow-md`}>
                <Icon size={16} />
              </div>
              <p className="text-[var(--text-muted)] text-xs font-medium mb-1">{label}</p>
              <p className="font-display text-2xl font-black text-[var(--text-primary)]">{value}</p>
            </div>
          ))}
        </div>

        <div className="flex gap-3 flex-wrap">
          <div className="flex-1 relative min-w-48">
            <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] pointer-events-none" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nome ou nicho..."
              className="input-premium pl-10 pr-4 py-2.5 text-sm"
            />
          </div>

          <div className="relative">
            <Filter size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)] pointer-events-none" />
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filtrar por status"
              className="input-premium pl-8 pr-6 py-2.5 text-sm cursor-pointer w-auto"
            >
              <option value="todos">Todos</option>
              <option value="trial">Trial</option>
              <option value="ativo">Ativos</option>
              <option value="pausado">Pausados</option>
              <option value="cancelado">Cancelados</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-violet-500/20 to-fuchsia-600/20 flex items-center justify-center animate-pulse">
              <Zap size={22} className="text-violet-500" />
            </div>
            <p className="text-[var(--text-muted)] text-sm">Carregando clientes...</p>
          </div>
        ) : filtrados.length === 0 ? (
          <div className="text-center py-16">
            <Building2 size={36} className="text-[var(--text-muted)] mx-auto mb-3 opacity-60" />
            <p className="text-[var(--text-secondary)] font-semibold">
              {tenants.length === 0 ? "Nenhum cliente cadastrado ainda." : "Nenhum resultado para o filtro."}
            </p>
          </div>
        ) : (
          <div className="space-y-3 pb-8">
            {filtrados.map((t) => (
              <TenantCard key={t.id} tenant={t} onUpdate={atualizar} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
