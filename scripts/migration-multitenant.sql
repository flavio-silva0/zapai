-- ============================================================
--  ZapAI — Migration Multi-Tenant (Fase 1)
--  Execute este arquivo no Supabase → SQL Editor
--  Ordem de execução: top → bottom
-- ============================================================

-- ── 1. TENANTS (seus clientes) ────────────────────────────────
create table if not exists tenants (
  id              uuid primary key default gen_random_uuid(),
  nome            text not null,
  nicho           text not null default 'geral',
  status          text not null default 'trial'
                  check (status in ('trial', 'ativo', 'pausado', 'cancelado')),

  -- Identidade do agente
  bot_name        text not null default 'ZapAI',
  bot_emoji       text not null default '🤖',
  clinic_name     text,
  clinic_phone    text,

  -- Prompt da IA (texto completo, editável pelo painel)
  prompt_text     text,

  -- WhatsApp (preenchido por você no painel admin após fechar cliente)
  phone_number_id text unique, -- Meta Cloud API: ID do número
  wa_access_token text,        -- Meta Cloud API: token de acesso

  -- Controle
  trial_ends_at   timestamptz not null default (now() + interval '7 days'),
  plan            text not null default 'starter'
                  check (plan in ('basic', 'starter', 'growth', 'pro', 'enterprise')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- ── 2. USERS (usuários do painel, vinculados a um tenant) ─────
create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid references tenants(id) on delete cascade,
  -- tenant_id NULL = super_admin (você)
  email         text unique not null,
  password_hash text not null,
  nome          text not null default 'Usuário',
  role          text not null default 'owner'
                check (role in ('owner', 'agent', 'viewer', 'super_admin')),
  is_active     boolean not null default true,
  created_at    timestamptz not null default now()
);

-- ── 3. ADICIONAR tenant_id NAS TABELAS EXISTENTES ────────────
-- users_whatsapp (leads/contatos do WhatsApp)
alter table users_whatsapp
  add column if not exists tenant_id uuid references tenants(id) on delete cascade;

-- messages
alter table messages
  add column if not exists tenant_id uuid references tenants(id) on delete cascade;

-- ── 4. ÍNDICES DE PERFORMANCE ─────────────────────────────────
create index if not exists idx_users_whatsapp_tenant_id on users_whatsapp(tenant_id);
create index if not exists idx_messages_tenant_id on messages(tenant_id);
create index if not exists idx_users_tenant_id    on users(tenant_id);
create index if not exists idx_tenants_status     on tenants(status);

-- ── 5. FUNÇÃO: updated_at automático ─────────────────────────
create or replace function set_updated_at_timestamp()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists tenants_updated_at on tenants;
drop trigger if exists trg_tenants_updated_at on tenants;
create trigger trg_tenants_updated_at
  before update on tenants
  for each row execute function set_updated_at_timestamp();

-- ── 6. RLS — Row Level Security ───────────────────────────────
-- Bloqueia acesso direto via anon/authenticated e restringe ao service_role.
alter table tenants enable row level security;
alter table users enable row level security;
alter table users_whatsapp enable row level security;
alter table messages enable row level security;
alter table knowledge_base enable row level security;

revoke all on table tenants, users, users_whatsapp, messages, knowledge_base
  from public, anon, authenticated;
grant all on table tenants, users, users_whatsapp, messages, knowledge_base
  to service_role;

drop policy if exists "service_role bypass" on tenants;
create policy "service_role bypass" on tenants
  to service_role using (true) with check (true);

drop policy if exists "service_role bypass" on users;
create policy "service_role bypass" on users
  to service_role using (true) with check (true);

drop policy if exists "service_role bypass" on users_whatsapp;
create policy "service_role bypass" on users_whatsapp
  to service_role using (true) with check (true);

drop policy if exists "service_role bypass" on messages;
create policy "service_role bypass" on messages
  to service_role using (true) with check (true);

drop policy if exists "service_role bypass" on knowledge_base;
create policy "service_role bypass" on knowledge_base
  to service_role using (true) with check (true);

-- ── 7. VERIFICAÇÃO ────────────────────────────────────────────
-- Execute para confirmar que as tabelas foram criadas:
-- select table_name from information_schema.tables
-- where table_schema = 'public'
-- order by table_name;
