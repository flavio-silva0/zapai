-- ============================================================
-- ZapAI — Go-Live Database Hardening (Production Existing DB)
-- Divide em duas migrações atômicas e idempotentes:
--   1. go_live_additive_hardening
--   2. go_live_policies_and_constraints
-- Compatível com schema real (tenants.id=uuid, users_whatsapp.id/messages.id=bigint).
-- ============================================================

-- ============================================================
-- MIGRATION 1: go_live_additive_hardening
-- ============================================================
begin;

-- 1. Habilitar RLS em todas as tabelas de aplicação e cadastro
alter table public.users_whatsapp enable row level security;
alter table public.messages enable row level security;
alter table public.knowledge_base enable row level security;
alter table public.tenants enable row level security;
alter table public.users enable row level security;
alter table public.ai_usage enable row level security;
alter table public.billing_invoices enable row level security;
alter table public.account_registrations enable row level security;
alter table public.account_profiles enable row level security;

-- 2. Revogar privilégios públicos/anon/authenticated e restringir a service_role
revoke all on table
  public.users_whatsapp,
  public.messages,
  public.knowledge_base,
  public.tenants,
  public.users,
  public.ai_usage,
  public.billing_invoices,
  public.account_registrations,
  public.account_profiles
from public, anon, authenticated;

grant all on table
  public.users_whatsapp,
  public.messages,
  public.knowledge_base,
  public.tenants,
  public.users,
  public.ai_usage,
  public.billing_invoices,
  public.account_registrations,
  public.account_profiles
to service_role;

-- 3. Políticas explícitas para service_role
do $$
declare
  tbl text;
  pol text;
begin
  foreach tbl in array array[
    'knowledge_base',
    'users_whatsapp',
    'messages',
    'tenants',
    'users',
    'ai_usage',
    'billing_invoices',
    'account_registrations',
    'account_profiles'
  ]
  loop
    pol := 'service_role full access ' || tbl;
    if not exists (
      select 1
      from pg_policies
      where schemaname = 'public'
        and tablename = tbl
        and policyname = pol
    ) then
      execute format(
        'create policy %I on public.%I for all to service_role using (true) with check (true)',
        pol, tbl
      );
    end if;
  end loop;
end $$;

-- 4. Tabela de idempotência de webhooks WhatsApp (patient_id text evita choque bigint/uuid)
create table if not exists public.whatsapp_message_processing (
  id                  uuid primary key default gen_random_uuid(),
  whatsapp_message_id text not null unique,
  tenant_id           uuid references public.tenants(id) on delete cascade,
  patient_id          text,
  phone_number_id     text,
  from_phone          text,
  status              text not null default 'received'
                      check (status in ('received', 'processing', 'answered', 'failed')),
  last_error          text,
  received_at         timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists idx_whatsapp_message_processing_tenant_id
  on public.whatsapp_message_processing(tenant_id);
create index if not exists idx_whatsapp_message_processing_status
  on public.whatsapp_message_processing(status);
create index if not exists idx_whatsapp_message_processing_status_updated
  on public.whatsapp_message_processing(status, updated_at);

alter table public.whatsapp_message_processing enable row level security;
revoke all on table public.whatsapp_message_processing from public, anon, authenticated;
grant all on table public.whatsapp_message_processing to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'whatsapp_message_processing'
      and policyname = 'service_role full access whatsapp_message_processing'
  ) then
    create policy "service_role full access whatsapp_message_processing"
      on public.whatsapp_message_processing
      for all to service_role using (true) with check (true);
  end if;
end $$;

-- 5. Tabela de idempotência de eventos de webhook de billing (Stripe / Asaas)
create table if not exists public.billing_webhook_events (
  provider     text not null,
  event_id     text not null,
  event_type   text,
  payload      jsonb,
  processed_at timestamptz not null default now(),
  primary key (provider, event_id)
);

alter table public.billing_webhook_events enable row level security;
revoke all on table public.billing_webhook_events from public, anon, authenticated;
grant all on table public.billing_webhook_events to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'billing_webhook_events'
      and policyname = 'service_role full access billing_webhook_events'
  ) then
    create policy "service_role full access billing_webhook_events"
      on public.billing_webhook_events
      for all to service_role using (true) with check (true);
  end if;
end $$;

-- 6. Alinhamento de colunas, defaults e integridade tenant_id
alter table public.tenants add column if not exists is_ai_active boolean not null default true;
alter table public.tenants alter column bot_name set default 'ZapAI';
alter table public.tenants alter column plan set default 'starter';

alter table public.users_whatsapp add column if not exists updated_at timestamptz default now();
alter table public.users_whatsapp alter column nome set default 'Contato';
alter table public.users_whatsapp alter column tenant_id set not null;

alter table public.messages alter column tenant_id set not null;

-- 7. Função e triggers de updated_at automático
create or replace function public.set_updated_at_timestamp()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists tenants_updated_at on public.tenants;
drop trigger if exists trg_tenants_updated_at on public.tenants;
create trigger trg_tenants_updated_at
  before update on public.tenants
  for each row execute function public.set_updated_at_timestamp();

drop trigger if exists trg_users_whatsapp_updated_at on public.users_whatsapp;
create trigger trg_users_whatsapp_updated_at
  before update on public.users_whatsapp
  for each row execute function public.set_updated_at_timestamp();

drop trigger if exists trg_billing_invoices_updated_at on public.billing_invoices;
create trigger trg_billing_invoices_updated_at
  before update on public.billing_invoices
  for each row execute function public.set_updated_at_timestamp();

drop trigger if exists trg_whatsapp_message_processing_updated_at on public.whatsapp_message_processing;
create trigger trg_whatsapp_message_processing_updated_at
  before update on public.whatsapp_message_processing
  for each row execute function public.set_updated_at_timestamp();

-- 8. RPC match_knowledge endurecida (search_path seguro + privilégio apenas service_role)
create or replace function public.match_knowledge (
  query_embedding vector(768),
  match_threshold double precision,
  match_count integer,
  p_tenant_id uuid
)
returns table (
  id uuid,
  content text,
  similarity double precision
)
language sql stable
set search_path to 'public', 'pg_temp'
as $$
  select
    kb.id,
    kb.content,
    1 - (kb.embedding <=> query_embedding) as similarity
  from public.knowledge_base kb
  where kb.tenant_id = p_tenant_id
    and kb.embedding is not null
    and 1 - (kb.embedding <=> query_embedding) > match_threshold
  order by kb.embedding <=> query_embedding
  limit match_count;
$$;

revoke all on function public.match_knowledge(vector, double precision, integer, uuid)
  from public, anon, authenticated;
grant execute on function public.match_knowledge(vector, double precision, integer, uuid)
  to service_role;

-- 9. RPC reserve_ai_call alinhada com o catálogo oficial de planos (150/600/1500/3000/6000)
create or replace function public.reserve_ai_call(p_tenant_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  account public.tenants;
  daily_limit integer;
  minute_limit integer := 60;
  current_minute timestamptz := date_trunc('minute', now());
  current_day date := (now() at time zone 'UTC')::date;
  reserved integer;
begin
  select * into account from public.tenants where id = p_tenant_id;
  if not found or account.status not in ('trial', 'ativo') then
    return false;
  end if;
  if account.status = 'trial' and (account.trial_ends_at is null or account.trial_ends_at <= now()) then
    return false;
  end if;

  daily_limit := case
    when account.status = 'trial' then 150
    when account.plan in ('basic', 'starter') then 600
    when account.plan = 'growth' then 1500
    when account.plan = 'pro' then 3000
    when account.plan = 'enterprise' then 6000
    else 0
  end;

  if daily_limit = 0 then
    return false;
  end if;

  insert into public.ai_usage(tenant_id, day, calls, minute, minute_calls)
    values (p_tenant_id, current_day, 1, current_minute, 1)
  on conflict (tenant_id, day) do update set
    calls = ai_usage.calls + 1,
    minute = current_minute,
    minute_calls = case
      when ai_usage.minute = current_minute then ai_usage.minute_calls + 1
      else 1
    end
  where ai_usage.calls < daily_limit
    and (ai_usage.minute <> current_minute or ai_usage.minute_calls < minute_limit)
  returning calls into reserved;

  return reserved is not null;
end;
$$;

revoke all on function public.reserve_ai_call(uuid) from public, anon, authenticated;
grant execute on function public.reserve_ai_call(uuid) to service_role;

-- 10. RPC complete_account_registration preservando o plano escolhido no cadastro
create or replace function public.complete_account_registration(p_auth_id uuid, p_email text, p_profile jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_tenant uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_auth_id::text, 0));
  if not exists (
    select 1 from auth.users
    where id = p_auth_id and lower(email) = lower(p_email) and email_confirmed_at is not null
  ) then
    raise exception 'Unverified identity';
  end if;

  select id into v_user from public.users where auth_user_id = p_auth_id;
  if v_user is not null then
    return v_user;
  end if;

  insert into public.tenants(nome, nicho, clinic_name, bot_name, bot_emoji, status, plan, max_leads)
  values (
    p_profile->>'businessName',
    p_profile->>'nicho',
    p_profile->>'businessName',
    'ZapAI',
    '🤖',
    'trial',
    case when (p_profile->>'plan') in ('starter', 'growth', 'pro', 'enterprise')
      then p_profile->>'plan'
      else 'starter'
    end,
    case p_profile->>'plan'
      when 'growth' then 300
      when 'pro' then 500
      when 'enterprise' then null
      else 150
    end
  )
  returning id into v_tenant;

  insert into public.users(tenant_id, email, nome, password_hash, role, auth_user_id)
  values (
    v_tenant,
    lower(p_email),
    p_profile->>'nome',
    'supabase:' || gen_random_uuid()::text,
    'owner',
    p_auth_id
  )
  returning id into v_user;

  insert into public.account_profiles(user_id, profile) values (v_user, p_profile);
  delete from public.account_registrations where auth_user_id = p_auth_id;
  return v_user;
end;
$$;

revoke all on function public.complete_account_registration(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.complete_account_registration(uuid, text, jsonb) to service_role;

-- 11. Índices de performance vetorial (HNSW) e notificações/CRM
create index if not exists idx_knowledge_base_embedding_hnsw
  on public.knowledge_base using hnsw (embedding vector_cosine_ops);

create index if not exists idx_messages_tenant_origin_created
  on public.messages (tenant_id, origin, created_at desc);

commit;

-- ============================================================
-- MIGRATION 2: go_live_policies_and_constraints
-- ============================================================
begin;

-- Remover políticas legadas permissivas anteriores ao multi-tenant
drop policy if exists "dentistai_messages_all" on public.messages;
drop policy if exists "dentistai_patients_all" on public.users_whatsapp;

-- Atualizar check de status_kanban para suportar todos os estágios do painel
alter table public.users_whatsapp drop constraint if exists patients_status_kanban_check;
alter table public.users_whatsapp drop constraint if exists users_whatsapp_status_kanban_check;
alter table public.users_whatsapp
  add constraint patients_status_kanban_check
  check (status_kanban in ('Novo', 'Em Atendimento', 'Agendado', 'Finalizado', 'Convertido', 'Resolvido'));

-- Atualizar check de status de faturas para suportar 'failed' (invoice.payment_failed)
alter table public.billing_invoices drop constraint if exists billing_invoices_status_check;
alter table public.billing_invoices
  add constraint billing_invoices_status_check
  check (status in ('pending', 'paid', 'overdue', 'failed', 'canceled', 'refunded'));

commit;
