import { useContext, useState, useEffect } from "react";
import { Outlet, NavLink, Link, useLocation, useNavigate } from "react-router-dom";
import { AuthContext } from "../context/AuthContext";
import {
  LayoutDashboard, MessageSquare, LogOut,
  Smartphone, User, ShieldAlert,
  Settings, TrendingUp, Plug, BookOpen,
  Menu, X, Zap, Sparkles, Search, KanbanSquare, Bot, AlertTriangle, ArrowRight
} from "lucide-react";
import { apiFetch } from "../api";
import ThemeToggle from "./ThemeToggle";
import NotificationBell from "./NotificationBell";

export default function Layout() {
  const { user, tenant, logout, subscriptionPaused, pausedBanner } = useContext(AuthContext);
  const location = useLocation();
  const navigate = useNavigate();

  const isSuperAdmin = user?.role === "super_admin";
  const botName  = isSuperAdmin ? "Admin" : (tenant?.bot_name || "Assistente");
  const botEmoji = tenant?.bot_emoji || "✨";
  const clinica  = isSuperAdmin ? "Sistema Master" : (tenant?.nome || user?.nome || "Painel");

  const [whatsappNumero, setWhatsappNumero] = useState(null);
  const [whatsappConnected, setWhatsappConnected] = useState(false);
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [headerSearch, setHeaderSearch] = useState("");

  useEffect(() => {
    document.title = "ZapAI — Painel de Atendimento";
  }, []);

  useEffect(() => {
    apiFetch("/api/stats")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) {
          setWhatsappConnected(Boolean(d.whatsappConnected));
          setWhatsappNumero(d.whatsappNumero ?? d.zapaiNumero ?? null);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setIsMobileOpen(false);
  }, [location.pathname]);

  const NAV_GROUPS = [
    {
      label: "Principal",
      items: [
        { to: "/painel",          icon: LayoutDashboard, label: "Visão Geral",      desc: "Métricas e conversas" },
        { to: "/painel/crm",      icon: KanbanSquare,    label: "CRM & Funil",      desc: "Kanban e gestão de leads" },
        { to: "/painel/chat",     icon: MessageSquare,   label: "Mensagens",         desc: "Inbox de atendimentos" },
      ]
    },
    {
      label: "Atendimento",
      items: [
        { to: "/painel/ia",       icon: Sparkles,        label: "Personalidade",     desc: "Configure o atendente" },
        { to: "/painel/treinamento", icon: BookOpen,     label: "Base de Conhecimento", desc: "FAQs e documentos" },
        { to: "/painel/test",     icon: Bot,             label: "Simulador / Teste", desc: "Simulação do atendente" },
        { to: "/painel/canais",   icon: Plug,            label: "Canais & Integrações", desc: "WhatsApp e outros" },
      ]
    },
    {
      label: "Resultados",
      items: [
        { to: "/painel/analytics", icon: TrendingUp,     label: "Análise & Relatórios", desc: "Performance de conversão" },
        { to: "/painel/perfil",    icon: User,           label: "Meu Perfil",        desc: "Conta e preferências" },
        { to: "/painel/configuracoes", icon: Settings,   label: "Configurações",     desc: "Sistema e integrações" },
      ]
    }
  ];

  const isConnected = Boolean(tenant?.phone_number_id || whatsappConnected);
  const normalizedWhatsappNumero = whatsappNumero && !/^cloud api$/i.test(String(whatsappNumero).trim())
    ? whatsappNumero
    : null;
  const phoneDisplay = !isConnected
    ? "Não conectado"
    : tenant?.clinic_phone
      ? `+${String(tenant.clinic_phone).replace(/^\+/, "")}`
      : normalizedWhatsappNumero
        ? `+${String(normalizedWhatsappNumero).replace(/^\+/, "")}`
        : "Cloud API conectada";

  const handleHeaderSearchSubmit = (e) => {
    e.preventDefault();
    const q = headerSearch.trim();
    navigate(q ? `/painel/chat?q=${encodeURIComponent(q)}` : "/painel/chat");
  };

  return (
    <div className="flex h-[100dvh] overflow-hidden bg-[var(--bg-base)] text-[var(--text-primary)]">

      {/* ── Overlay Mobile ── */}
      {isMobileOpen && (
        <div
          className="fixed inset-0 bg-black/70 backdrop-blur-md z-40 lg:hidden"
          onClick={() => setIsMobileOpen(false)}
        />
      )}

      {/* ── Sidebar ──────────────────────────────────────────── */}
      <aside
        className={`fixed inset-y-0 left-0 transform ${isMobileOpen ? "translate-x-0" : "-translate-x-full"} lg:relative lg:translate-x-0 w-64 min-w-[256px] flex flex-col z-50 transition-transform duration-300 ease-in-out bg-[var(--bg-surface)] border-r border-[var(--border-medium)]`}
      >
        {/* Top gradient accent line */}
        <div className="h-1 w-full bg-gradient-to-r from-[var(--clr-primary)] to-[var(--clr-info)]" />

        {/* ── Logo ── */}
        <div className="px-5 pt-5 pb-4 border-b border-[var(--border-medium)]">
          <div className="flex items-center justify-between">
            <Link to="/painel" className="flex items-center group w-fit" aria-label="ZapAI Painel Principal">
              <img
                src="/zapai-logo-dark.png"
                alt="ZapAI Logo"
                className="h-11 md:h-12 w-auto object-contain block dark:hidden group-hover:scale-105 transition-transform duration-200"
              />
              <img
                src="/zapai-logo-light.png"
                alt="ZapAI Logo"
                className="h-11 md:h-12 w-auto object-contain hidden dark:block group-hover:scale-105 transition-transform duration-200"
              />
            </Link>

            <button
              type="button"
              aria-label="Fechar menu de navegação"
              className="lg:hidden p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-all"
              onClick={() => setIsMobileOpen(false)}
            >
              <X size={18} />
            </button>
          </div>

          {/* Tenant pill */}
          <div className="mt-4 rounded-xl px-3 py-2.5 flex items-center gap-2.5 bg-[var(--bg-surface-active)]/40 border border-[var(--border-subtle)]">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center text-sm flex-shrink-0 bg-[var(--clr-primary)]/15 text-[var(--clr-primary)]">
              {isSuperAdmin ? <Settings size={16} /> : (botEmoji && botEmoji !== "✨" && botEmoji !== "🤖" ? botEmoji : <Bot size={16} />)}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[var(--text-primary)] text-[13px] font-semibold truncate leading-tight">{botName}</p>
              <p className="text-[10px] font-bold uppercase tracking-wider truncate text-[var(--clr-primary)]">
                {isSuperAdmin ? "Super Admin" : clinica}
              </p>
            </div>
            <div className={`w-2 h-2 rounded-full shrink-0 ${isConnected ? "bg-[var(--clr-success)] animate-pulse" : "bg-[var(--text-muted)]"}`} />
          </div>
        </div>

        {/* ── Nav ── */}
        <nav className="flex-1 px-3 py-4 space-y-5 overflow-y-auto">
          {NAV_GROUPS.map(({ label, items }) => (
            <div key={label}>
              <p className="text-[10px] font-bold uppercase tracking-widest px-3 mb-1.5 text-[var(--text-muted)]">
                {label}
              </p>
              <div className="space-y-1">
                {items.map(({ to, icon: Icon, label: itemLabel }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={to === "/painel"}
                    className={({ isActive }) =>
                      `flex items-center gap-3 px-3 py-2 rounded-xl text-[13px] transition-all duration-150 group ${
                        isActive
                          ? "bg-[var(--clr-primary)]/12 text-[var(--clr-primary)] font-semibold shadow-xs"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] font-medium"
                      }`
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <Icon
                          size={16}
                          className={`shrink-0 transition-colors ${isActive ? "text-[var(--clr-primary)]" : "text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]"}`}
                        />
                        <span className="flex-1 truncate">{itemLabel}</span>
                      </>
                    )}
                  </NavLink>
                ))}
              </div>
            </div>
          ))}

          {/* Admin link */}
          {isSuperAdmin && (
            <div>
              <div className="h-px bg-[var(--border-subtle)] my-4 w-full" />
              <p className="text-[10px] font-bold uppercase tracking-widest text-[var(--text-muted)] px-3 mb-1.5">Admin</p>
              <NavLink
                to="/admin"
                className={({ isActive }) =>
                  `flex items-center gap-3 px-3 py-2 rounded-xl text-[13px] transition-all duration-150 ${
                    isActive
                      ? "bg-[var(--clr-danger)]/15 text-[var(--clr-danger)] font-semibold"
                      : "text-[var(--text-secondary)] hover:text-[var(--clr-danger)] hover:bg-[var(--clr-danger)]/10 font-medium"
                  }`
                }
              >
                <ShieldAlert size={16} className="text-[var(--clr-danger)] shrink-0" />
                Painel Admin
              </NavLink>
            </div>
          )}
        </nav>

        {/* ── Footer ── */}
        <div className="px-3 pb-4 space-y-2 border-t border-[var(--sidebar-border)] pt-4">
          {/* WhatsApp status */}
          {!isSuperAdmin && (
            <Link
              to="/painel/canais"
              className={`rounded-xl px-3 py-2.5 flex items-center gap-2.5 transition-colors hover:opacity-90 ${isConnected ? "bg-[var(--clr-success)]/10" : "bg-[var(--bg-surface-hover)] border border-[var(--border-subtle)]"}`}
            >
              <div className="relative shrink-0">
                <Smartphone size={13} className={isConnected ? "text-[var(--clr-success)]" : "text-[var(--text-muted)]"} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[9px] font-bold uppercase tracking-wider text-[var(--text-muted)]">WhatsApp</p>
                <p className={`text-[12px] font-mono truncate ${isConnected ? "text-emerald-700 dark:text-emerald-400" : "text-[var(--text-secondary)]"}`}>
                  {phoneDisplay}
                </p>
              </div>
              <span className={`text-[9px] px-1.5 py-0.5 rounded-md font-bold uppercase ${isConnected ? "bg-[var(--clr-success)] text-white" : "bg-amber-500/15 text-amber-700 dark:text-amber-300"}`}>
                {isConnected ? "Ativo" : "Configurar"}
              </span>
            </Link>
          )}

          {/* Logout */}
          <button
            type="button"
            onClick={logout}
            className="w-full flex items-center gap-2.5 px-3 py-2 text-[13px] rounded-xl transition-all hover:bg-[var(--clr-danger)]/10 group mt-1 text-[var(--text-secondary)]"
          >
            <LogOut size={14} className="group-hover:text-[var(--clr-danger)] transition-colors" />
            <span className="group-hover:text-[var(--clr-danger)] transition-colors">Sair do Painel</span>
          </button>
        </div>
      </aside>

      {/* ── Main Content ─────────────────────────────────────── */}
      <main className="flex-1 flex flex-col overflow-hidden relative bg-[var(--bg-base)] min-h-0 min-w-0">

        {/* Mobile Header */}
        <div className="lg:hidden flex items-center justify-between px-4 py-3 relative z-20 bg-[var(--bg-surface)] border-b border-[var(--sidebar-border)]">
          <Link to="/painel" className="flex items-center gap-2.5" aria-label="ZapAI Visão Geral">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-[var(--clr-primary)] to-[var(--clr-info)] flex items-center justify-center">
              <Zap size={15} className="text-white" strokeWidth={2.5} />
            </div>
            <span className="font-display font-black text-[17px] text-[var(--text-primary)] tracking-tight">
              Zap<span style={{ color: "var(--clr-primary)" }}>AI</span>
            </span>
          </Link>
          <div className="flex items-center gap-1.5">
            <ThemeToggle />
            <NotificationBell />
            <button
              type="button"
              aria-label="Abrir menu de navegação"
              onClick={() => setIsMobileOpen(true)}
              className="p-2 rounded-xl text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] transition-all"
            >
              <Menu size={19} />
            </button>
          </div>
        </div>

        {/* Background decorations */}
        <div className="absolute inset-0 bg-grid opacity-40 pointer-events-none" />
        <div className="absolute top-0 right-0 w-2/3 h-96 pointer-events-none"
          style={{ background: "radial-gradient(ellipse at top right, rgba(124,58,237,0.05) 0%, transparent 65%)" }} />
        <div className="absolute bottom-0 left-0 w-1/2 h-64 pointer-events-none"
          style={{ background: "radial-gradient(ellipse at bottom left, rgba(0,212,255,0.04) 0%, transparent 65%)" }} />

        <div className="flex-1 flex flex-col relative z-10 w-full max-w-full min-h-0">
          {/* ── Desktop Header ── */}
          <header className="hidden lg:flex items-center justify-between h-16 px-8 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] sticky top-0 z-40">
            <div className="flex items-center gap-4 flex-1">
              <form onSubmit={handleHeaderSearchSubmit} className="relative w-64 max-w-md hidden xl:block">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" size={16} />
                <input
                  type="text"
                  value={headerSearch}
                  onChange={(e) => setHeaderSearch(e.target.value)}
                  placeholder="Buscar atendimentos..."
                  aria-label="Buscar atendimentos"
                  className="w-full bg-[var(--bg-base)] border border-[var(--border-subtle)] rounded-lg pl-9 pr-4 py-1.5 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--clr-primary)]/60 transition-colors"
                />
              </form>
            </div>

            <div className="flex items-center gap-4">
              <ThemeToggle />
              <NotificationBell />

              <div className="w-px h-6 bg-[var(--border-medium)] mx-1" />

              <Link
                to="/painel/perfil"
                aria-label="Meu Perfil"
                title={user?.nome || "Meu Perfil"}
                className="flex items-center gap-3 group"
              >
                <div className="w-8 h-8 rounded-full bg-[var(--clr-primary)]/15 text-[var(--clr-primary)] flex items-center justify-center font-bold text-sm group-hover:ring-2 group-hover:ring-[var(--clr-primary)]/40 transition-all">
                  {user?.nome?.charAt(0)?.toUpperCase() || "U"}
                </div>
              </Link>
            </div>
          </header>

          {subscriptionPaused && (
            <div role="alert" className="px-4 lg:px-8 py-3 bg-amber-500/15 border-b border-amber-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-200">
                <AlertTriangle size={15} className="shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{pausedBanner || "Sua assinatura está pausada. Regularize o pagamento para reativar a atendente IA e os recursos operacionais."}</span>
              </div>
              <Link
                to="/painel/configuracoes?section=billing"
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold text-xs hover:bg-amber-400 transition-colors shrink-0 self-start sm:self-auto"
              >
                Regularizar Plano
                <ArrowRight size={13} />
              </Link>
            </div>
          )}

          <div className="flex-1 overflow-auto bg-[var(--bg-base)]">
            <Outlet />
          </div>
        </div>
      </main>
    </div>
  );
}
