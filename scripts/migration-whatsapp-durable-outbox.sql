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
create index if not exists whatsapp_outbox_patient_sending
  on public.whatsapp_outbox(tenant_id, patient_id) where state = 'sending';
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
    update public.whatsapp_outbox set state = 'unknown', last_error = 'meta_acceptance_unknown' where id = outgoing.id;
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
        attempts = attempts + 1, confirmation_until = clock_timestamp() + interval '2 minutes'
        where id = outgoing.id returning * into outgoing;
      return jsonb_build_object('action', 'send', 'id', outgoing.id, 'body', outgoing.body,
        'channel', outgoing.channel_id, 'patient_id', outgoing.patient_id, 'attempts', outgoing.attempts);
    end if;
  end if;

  update public.whatsapp_outbox set state = 'cancelled', last_error = outgoing.last_error, body = null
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
    values (outgoing.tenant_id, outgoing.patient_id, outgoing.body, 'bot') returning * into persisted;
  update public.whatsapp_outbox set state = 'accepted', provider_wamid = p_wamid, message_id = persisted.id,
    body = null, last_error = null where id = p_id;
  return jsonb_build_object('accepted', true, 'message', to_jsonb(persisted) - 'whatsapp_inbound_id');
end;
$$;

create or replace function public.checkpoint_whatsapp_send(
  p_turn uuid, p_lease uuid, p_id uuid, p_wamid text, p_retry_seconds integer, p_reason text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  outgoing public.whatsapp_outbox;
begin
  perform 1 from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found then return null; end if;
  select * into outgoing from public.whatsapp_outbox where id = p_id and turn_id = p_turn for update;
  if not found then return null; end if;
  if p_wamid is not null then return public.accept_whatsapp_send(p_id, p_wamid); end if;
  if outgoing.state = 'accepted' then return jsonb_build_object('accepted', true); end if;
  if outgoing.state <> 'sending' then return null; end if;
  if p_retry_seconds is not null then
    update public.whatsapp_outbox set state = 'pending', confirmation_until = null, last_error = p_reason,
      ready_at = clock_timestamp() + least(greatest(p_retry_seconds, 1), 300) * interval '1 second' where id = p_id;
    return jsonb_build_object('retry', true);
  end if;
  update public.whatsapp_outbox set state = 'failed', body = null, last_error = p_reason where id = p_id;
  return jsonb_build_object('failed', true);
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
  if not p_status = any(ranks) then return null; end if;
  select * into outgoing from public.whatsapp_outbox
    where channel_id = p_channel and (provider_wamid = p_wamid or id = p_id)
    order by (provider_wamid = p_wamid) desc nulls last limit 1 for update;
  if not found then return null; end if;
  receipt := public.accept_whatsapp_send(outgoing.id, p_wamid);
  if receipt is null then return null; end if;
  if array_position(ranks, p_status) > coalesce(array_position(ranks, outgoing.delivery_status), 0) then
    update public.whatsapp_outbox set delivery_status = p_status,
      last_error = case when p_status = 'failed' then coalesce('meta_delivery_failed:' || p_error, 'meta_delivery_failed') end
      where id = outgoing.id;
  end if;
  return receipt;
end;
$$;

create or replace function public.pause_whatsapp_contact(p_patient bigint, p_tenant uuid)
returns text language plpgsql set search_path = public, pg_temp as $$
begin
  update public.users_whatsapp set is_ai_active = false where id = p_patient and tenant_id = p_tenant;
  if not found then return 'missing'; end if;
  if exists(select 1 from public.whatsapp_outbox where patient_id = p_patient and tenant_id = p_tenant
      and state = 'sending' and confirmation_until > clock_timestamp())
  then return 'waiting'; end if;
  return 'ready';
end;
$$;

revoke all on function public.accept_whatsapp_send(uuid, text),
  public.stage_whatsapp_reply(uuid, uuid, bigint, text, jsonb, jsonb), public.begin_whatsapp_send(uuid, uuid),
  public.checkpoint_whatsapp_send(uuid, uuid, uuid, text, integer, text),
  public.record_whatsapp_delivery(text, uuid, text, text, integer),
  public.pause_whatsapp_contact(bigint, uuid) from public, anon, authenticated;
grant execute on function public.accept_whatsapp_send(uuid, text),
  public.stage_whatsapp_reply(uuid, uuid, bigint, text, jsonb, jsonb), public.begin_whatsapp_send(uuid, uuid),
  public.checkpoint_whatsapp_send(uuid, uuid, uuid, text, integer, text),
  public.record_whatsapp_delivery(text, uuid, text, text, integer),
  public.pause_whatsapp_contact(bigint, uuid) to service_role;

commit;
