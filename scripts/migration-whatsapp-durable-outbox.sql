-- Apply after migration-whatsapp-durable-inbox.sql.
begin;

alter table public.whatsapp_turns add column if not exists reply_outcomes jsonb;
create table if not exists public.whatsapp_outbox (
  id uuid primary key default gen_random_uuid(),
  turn_id uuid not null references public.whatsapp_turns(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  patient_id bigint not null references public.users_whatsapp(id) on delete cascade,
  channel_id text not null,
  part integer not null,
  body text,
  state text not null default 'pending'
    check (state in ('pending', 'sending', 'accepted', 'failed', 'unknown', 'cancelled')),
  attempts integer not null default 0,
  ready_at timestamptz not null default now(),
  confirmation_until timestamptz,
  provider_wamid text unique,
  message_id bigint references public.messages(id) on delete set null,
  delivery_status text check (delivery_status in ('sent', 'delivered', 'read', 'failed')),
  last_error text,
  unique(turn_id, part)
);
alter table public.whatsapp_outbox alter column turn_id drop not null;
alter table public.whatsapp_outbox add column if not exists manual_request_id uuid;
alter table public.whatsapp_outbox add column if not exists updated_at timestamptz not null default now();
create unique index if not exists whatsapp_outbox_manual_request
  on public.whatsapp_outbox(tenant_id, manual_request_id) where manual_request_id is not null;
create index if not exists whatsapp_outbox_patient_sending
  on public.whatsapp_outbox(tenant_id, patient_id) where state = 'sending';
create index if not exists whatsapp_outbox_attention
  on public.whatsapp_outbox(tenant_id, updated_at desc) where state in ('sending', 'unknown', 'failed');
create index if not exists whatsapp_outbox_delivery_failed
  on public.whatsapp_outbox(tenant_id, updated_at desc) where delivery_status = 'failed';
alter table public.whatsapp_outbox enable row level security;
revoke all on public.whatsapp_outbox from public, anon, authenticated;
grant all on public.whatsapp_outbox to service_role;

create or replace function public.stage_whatsapp_reply(
  p_turn uuid, p_lease uuid, p_patient bigint, p_channel text, p_texts jsonb, p_outcomes jsonb
)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare
  turn public.whatsapp_turns;
begin
  select * into turn from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  if turn.reply_outcomes is not null then return true; end if;
  if not exists(
    select 1 from public.users_whatsapp p join public.tenants t on t.id = p.tenant_id
    where p.id = p_patient and p.tenant_id = turn.tenant_id and p.telefone = turn.contact_phone and t.phone_number_id = p_channel
  ) then raise exception 'Invalid WhatsApp reply scope'; end if;
  insert into public.whatsapp_outbox(turn_id, tenant_id, patient_id, channel_id, part, body)
    select turn.id, turn.tenant_id, p_patient, p_channel, position, body
    from jsonb_array_elements_text(p_texts) with ordinality as input(body, position);
  update public.whatsapp_turns set reply_outcomes = p_outcomes where id = p_turn;
  return true;
end;
$$;

create or replace function public.begin_whatsapp_send(p_turn uuid, p_lease uuid)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  turn public.whatsapp_turns;
  outgoing public.whatsapp_outbox;
  bot_allowed boolean;
  account public.tenants;
begin
  select * into turn from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found then return null; end if;
  select * into outgoing from public.whatsapp_outbox
    where turn_id = p_turn and state <> 'accepted' order by part limit 1;
  if not found then return jsonb_build_object('action', 'done'); end if;

  -- Serialize the pause switch with the transition that authorizes a Meta request.
  select is_ai_active into bot_allowed from public.users_whatsapp
    where id = outgoing.patient_id and tenant_id = outgoing.tenant_id for no key update;
  select * into account from public.tenants where id = outgoing.tenant_id;
  select * into outgoing from public.whatsapp_outbox where id = outgoing.id for update;
  if not found then return jsonb_build_object('action', 'stop', 'reason', 'contact_removed'); end if;
  if outgoing.state = 'accepted' then return jsonb_build_object('action', 'next'); end if;
  if outgoing.state = 'sending' then
    if outgoing.confirmation_until > clock_timestamp() then
      return jsonb_build_object('action', 'wait');
    end if;
    update public.whatsapp_outbox set state = 'unknown', last_error = 'meta_acceptance_unknown', updated_at = clock_timestamp()
      where id = outgoing.id;
    outgoing.state := 'unknown';
    outgoing.last_error := 'meta_acceptance_unknown';
  end if;

  if outgoing.state = 'pending' then
    if bot_allowed is not true then
      outgoing.last_error := 'human_takeover';
    elsif account.phone_number_id is distinct from outgoing.channel_id then
      outgoing.last_error := 'whatsapp_channel_changed';
    elsif account.is_ai_active is false or account.status not in ('trial', 'ativo')
      or (account.status = 'trial' and coalesce(account.trial_ends_at, '-infinity') <= clock_timestamp()) then
      outgoing.last_error := 'tenant_ai_inactive';
    elsif outgoing.ready_at > clock_timestamp() then
      return jsonb_build_object('action', 'wait');
    else
      update public.whatsapp_outbox set state = 'sending',
        attempts = attempts + 1, confirmation_until = clock_timestamp() + interval '2 minutes', updated_at = clock_timestamp()
        where id = outgoing.id returning * into outgoing;
      return jsonb_build_object('action', 'send', 'id', outgoing.id, 'body', outgoing.body,
        'channel', outgoing.channel_id, 'patient_id', outgoing.patient_id, 'attempts', outgoing.attempts);
    end if;
  end if;

  update public.whatsapp_outbox set state = 'cancelled', last_error = outgoing.last_error, body = null, updated_at = clock_timestamp()
    where turn_id = p_turn and state = 'pending';
  return jsonb_build_object('action', 'stop', 'reason', outgoing.last_error);
end;
$$;

-- Row locking makes the checkpoint safe when HTTP completion and a status callback race.
create or replace function public.accept_whatsapp_send(p_id uuid, p_wamid text)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  outgoing public.whatsapp_outbox;
  persisted public.messages;
begin
  select * into outgoing from public.whatsapp_outbox where id = p_id for update;
  if not found or outgoing.state not in ('sending', 'unknown', 'accepted')
    or nullif(p_wamid, '') is null
    or (outgoing.provider_wamid is not null and outgoing.provider_wamid <> p_wamid)
  then return null; end if;
  if outgoing.state = 'accepted' then return jsonb_build_object('accepted', true); end if;

  insert into public.messages(tenant_id, patient_id, texto, origin)
    values (outgoing.tenant_id, outgoing.patient_id, outgoing.body,
      case when outgoing.manual_request_id is null then 'bot' else 'human' end) returning * into persisted;
  update public.whatsapp_outbox set state = 'accepted', provider_wamid = p_wamid, message_id = persisted.id,
    body = null, last_error = null, updated_at = clock_timestamp() where id = p_id;
  return jsonb_build_object('accepted', true, 'message', to_jsonb(persisted) - 'whatsapp_inbound_id');
end;
$$;

create or replace function public.save_whatsapp_send_checkpoint(
  p_id uuid, p_wamid text, p_retry_seconds integer, p_reason text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  outgoing public.whatsapp_outbox;
begin
  select * into outgoing from public.whatsapp_outbox where id = p_id for update;
  if not found then return null; end if;
  if p_wamid is not null then return public.accept_whatsapp_send(p_id, p_wamid); end if;
  if outgoing.state = 'accepted' then return jsonb_build_object('accepted', true); end if;
  if outgoing.state <> 'sending' then return null; end if;
  if p_retry_seconds is not null then
    update public.whatsapp_outbox set state = 'pending', confirmation_until = null, last_error = p_reason,
      updated_at = clock_timestamp(),
      ready_at = clock_timestamp() + least(greatest(p_retry_seconds, 1), 300) * interval '1 second' where id = p_id;
    return jsonb_build_object('retry', true);
  end if;
  update public.whatsapp_outbox set state = 'failed', body = null, last_error = p_reason, updated_at = clock_timestamp() where id = p_id;
  return jsonb_build_object('failed', true);
end;
$$;

create or replace function public.checkpoint_whatsapp_send(
  p_turn uuid, p_lease uuid, p_id uuid, p_wamid text, p_retry_seconds integer, p_reason text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
begin
  perform 1 from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found or not exists(select 1 from public.whatsapp_outbox where id = p_id and turn_id = p_turn) then return null; end if;
  return public.save_whatsapp_send_checkpoint(p_id, p_wamid, p_retry_seconds, p_reason);
end;
$$;

create or replace function public.record_whatsapp_delivery(
  p_channel text, p_id uuid, p_wamid text, p_status text, p_error integer
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  outgoing public.whatsapp_outbox;
  receipt jsonb;
  ranks text[] := array['sent','failed','delivered','read'];
begin
  if p_status is null or not p_status = any(ranks) then return null; end if;
  select * into outgoing from public.whatsapp_outbox
    where channel_id = p_channel and (provider_wamid = p_wamid or id = p_id)
    order by (provider_wamid = p_wamid) desc nulls last limit 1 for update;
  if not found then return null; end if;
  receipt := public.accept_whatsapp_send(outgoing.id, p_wamid);
  if receipt is null then return null; end if;
  if array_position(ranks, p_status) > coalesce(array_position(ranks, outgoing.delivery_status), 0) then
    update public.whatsapp_outbox set delivery_status = p_status,
      last_error = case when p_status = 'failed' then coalesce('meta_delivery_failed:' || p_error, 'meta_delivery_failed') end,
      updated_at = clock_timestamp()
      where id = outgoing.id;
  end if;
  return receipt;
end;
$$;

create or replace function public.reserve_whatsapp_manual_send(
  p_patient bigint, p_tenant uuid, p_request uuid, p_channel text, p_text text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  outgoing public.whatsapp_outbox;
  persisted public.messages;
begin
  perform 1 from public.users_whatsapp where id = p_patient and tenant_id = p_tenant for no key update;
  if not found then return jsonb_build_object('action', 'missing'); end if;
  select * into outgoing from public.whatsapp_outbox
    where tenant_id = p_tenant and manual_request_id = p_request for update;
  if found then
    if outgoing.patient_id <> p_patient then return jsonb_build_object('action', 'conflict'); end if;
    if outgoing.state = 'accepted' then
      select * into persisted from public.messages where id = outgoing.message_id;
      if not found or persisted.texto is distinct from p_text then return jsonb_build_object('action', 'conflict'); end if;
      return jsonb_build_object('action', 'accepted', 'message', to_jsonb(persisted) - 'whatsapp_inbound_id');
    end if;
    if outgoing.body is not null and outgoing.body is distinct from p_text then
      return jsonb_build_object('action', 'conflict');
    end if;
    if outgoing.state = 'sending' and outgoing.confirmation_until <= clock_timestamp() then
      update public.whatsapp_outbox set state = 'unknown', last_error = 'meta_acceptance_unknown', updated_at = clock_timestamp()
        where id = outgoing.id;
      outgoing.state := 'unknown';
    end if;
    if outgoing.state in ('unknown', 'failed') then
      return jsonb_build_object('action', outgoing.state, 'reason', outgoing.last_error);
    end if;
    if outgoing.state = 'sending' or outgoing.ready_at > clock_timestamp() then
      return jsonb_build_object('action', 'waiting');
    end if;
    if outgoing.channel_id is distinct from p_channel then return jsonb_build_object('action', 'conflict'); end if;
  end if;

  if not exists(select 1 from public.tenants where id = p_tenant and phone_number_id = p_channel) then
    return jsonb_build_object('action', 'missing');
  end if;
  update public.users_whatsapp set is_ai_active = false where id = p_patient and tenant_id = p_tenant and is_ai_active is distinct from false;
  if exists(select 1 from public.whatsapp_outbox where patient_id = p_patient and tenant_id = p_tenant
      and state = 'sending' and confirmation_until > clock_timestamp()) then
    return jsonb_build_object('action', 'waiting');
  end if;
  if outgoing.id is null then
    insert into public.whatsapp_outbox(tenant_id, patient_id, channel_id, part, body, manual_request_id)
      values (p_tenant, p_patient, p_channel, 1, p_text, p_request)
      on conflict (tenant_id, manual_request_id) where manual_request_id is not null do nothing
      returning * into outgoing;
    if not found then return jsonb_build_object('action', 'conflict'); end if;
  end if;
  update public.whatsapp_outbox set state = 'sending', attempts = attempts + 1,
    confirmation_until = clock_timestamp() + interval '2 minutes', updated_at = clock_timestamp()
    where id = outgoing.id returning * into outgoing;
  return jsonb_build_object('action', 'send', 'id', outgoing.id, 'attempts', outgoing.attempts);
end;
$$;

create or replace function public.checkpoint_whatsapp_manual_send(
  p_tenant uuid, p_id uuid, p_wamid text, p_retry_seconds integer, p_reason text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists(select 1 from public.whatsapp_outbox where id = p_id and tenant_id = p_tenant and manual_request_id is not null)
  then return null; end if;
  return public.save_whatsapp_send_checkpoint(p_id, p_wamid, p_retry_seconds, p_reason);
end;
$$;

drop function if exists public.pause_whatsapp_contact(bigint, uuid);
revoke all on function public.accept_whatsapp_send(uuid, text),
  public.save_whatsapp_send_checkpoint(uuid, text, integer, text),
  public.stage_whatsapp_reply(uuid, uuid, bigint, text, jsonb, jsonb), public.begin_whatsapp_send(uuid, uuid),
  public.checkpoint_whatsapp_send(uuid, uuid, uuid, text, integer, text),
  public.record_whatsapp_delivery(text, uuid, text, text, integer),
  public.reserve_whatsapp_manual_send(bigint, uuid, uuid, text, text),
  public.checkpoint_whatsapp_manual_send(uuid, uuid, text, integer, text) from public, anon, authenticated;
grant execute on function public.accept_whatsapp_send(uuid, text),
  public.save_whatsapp_send_checkpoint(uuid, text, integer, text),
  public.stage_whatsapp_reply(uuid, uuid, bigint, text, jsonb, jsonb), public.begin_whatsapp_send(uuid, uuid),
  public.checkpoint_whatsapp_send(uuid, uuid, uuid, text, integer, text),
  public.record_whatsapp_delivery(text, uuid, text, text, integer),
  public.reserve_whatsapp_manual_send(bigint, uuid, uuid, text, text),
  public.checkpoint_whatsapp_manual_send(uuid, uuid, text, integer, text) to service_role;

commit;
