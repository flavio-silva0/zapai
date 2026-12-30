-- Apply before enabling WHATSAPP_DURABLE_QUEUE. Existing receipts stay intact.
begin;

create table if not exists public.whatsapp_turns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  contact_phone text not null,
  state text not null default 'queued' check (state in ('queued', 'working', 'done', 'failed')),
  available_at timestamptz not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  attempts integer not null default 0
);

create unique index if not exists whatsapp_turns_queued_contact
  on public.whatsapp_turns(tenant_id, contact_phone) where state = 'queued';
create unique index if not exists whatsapp_turns_working_contact
  on public.whatsapp_turns(tenant_id, contact_phone) where state = 'working';
create index if not exists whatsapp_turns_ready
  on public.whatsapp_turns(available_at) where state = 'queued';
create index if not exists whatsapp_turns_expired
  on public.whatsapp_turns(lease_until) where state = 'working';

create sequence if not exists public.whatsapp_queue_order;
revoke all on sequence public.whatsapp_queue_order from public, anon, authenticated;
grant usage on sequence public.whatsapp_queue_order to service_role;

alter table public.whatsapp_message_processing
  add column if not exists queue_turn_id uuid references public.whatsapp_turns(id) on delete set null,
  add column if not exists queue_order bigint,
  add column if not exists queue_payload jsonb;
create index if not exists whatsapp_processing_queue_turn
  on public.whatsapp_message_processing(queue_turn_id) where queue_turn_id is not null;

alter table public.messages add column if not exists whatsapp_inbound_id text;
create unique index if not exists messages_whatsapp_inbound_id
  on public.messages(whatsapp_inbound_id);

alter table public.whatsapp_turns enable row level security;
revoke all on public.whatsapp_turns from public, anon, authenticated;
grant all on public.whatsapp_turns to service_role;

create or replace function public.enqueue_whatsapp_events(p_events jsonb)
returns integer language plpgsql set search_path = public, pg_temp as $$
declare
  event record;
  receipt_id uuid;
  turn_id uuid;
  accepted integer := 0;
begin
  for event in
    select t.id as tenant_id, e.channel, e.phone, e.payload,
           least(greatest(e.debounce_ms, 0), 30000) as debounce_ms
    from jsonb_array_elements(p_events) with ordinality as input(item, position)
    cross join lateral jsonb_to_record(input.item) as e(channel text, phone text, payload jsonb, debounce_ms integer)
    join public.tenants t on t.phone_number_id = e.channel
    order by t.id, e.phone, input.position
  loop
    insert into public.whatsapp_message_processing(whatsapp_message_id, tenant_id, phone_number_id, from_phone, queue_payload, received_at, queue_order)
      values (event.payload->'message'->>'id', event.tenant_id, event.channel, event.phone, event.payload,
              clock_timestamp(), nextval('public.whatsapp_queue_order'))
      on conflict (whatsapp_message_id) do nothing returning id into receipt_id;
    if receipt_id is null then continue; end if;

    insert into public.whatsapp_turns(tenant_id, contact_phone, available_at)
      values (event.tenant_id, event.phone, clock_timestamp() + event.debounce_ms * interval '1 millisecond')
      on conflict (tenant_id, contact_phone) where state = 'queued' do update
        set available_at = least(
          public.whatsapp_turns.created_at + interval '30 seconds',
          greatest(public.whatsapp_turns.available_at, excluded.available_at)
        )
      returning id into turn_id;
    update public.whatsapp_message_processing set queue_turn_id = turn_id where id = receipt_id;
    accepted := accepted + 1;
  end loop;
  return accepted;
end;
$$;

create or replace function public.claim_whatsapp_turn()
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  turn public.whatsapp_turns;
  events jsonb;
begin
  select t.* into turn
  from public.whatsapp_turns t
  where (t.state = 'working' and t.lease_until <= clock_timestamp())
    or (t.state = 'queued' and t.available_at <= clock_timestamp() and not exists (
      select 1 from public.whatsapp_turns active
      where active.tenant_id = t.tenant_id and active.contact_phone = t.contact_phone and active.state = 'working'
    ))
  order by case when t.state = 'working' then t.lease_until else t.available_at end, t.id
  limit 1 for update of t skip locked;
  if not found then return null; end if;

  update public.whatsapp_turns
    set state = 'working', lease_token = gen_random_uuid(), lease_until = clock_timestamp() + interval '90 seconds',
        attempts = attempts + 1
    where id = turn.id returning * into turn;
  select coalesce(jsonb_agg(p.queue_payload order by p.queue_order), '[]')
    into events from public.whatsapp_message_processing p where p.queue_turn_id = turn.id and p.queue_payload is not null;
  return to_jsonb(turn) || jsonb_build_object('events', events);
end;
$$;

create or replace function public.renew_whatsapp_turn(p_turn uuid, p_lease uuid)
returns boolean language sql set search_path = public, pg_temp as $$
  with renewed as (
    update public.whatsapp_turns set lease_until = clock_timestamp() + interval '90 seconds'
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp()
    returning id
  )
  select exists(select 1 from renewed);
$$;

create or replace function public.store_whatsapp_inbound(
  p_turn uuid, p_lease uuid, p_wamid text, p_patient bigint, p_text text
)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  turn public.whatsapp_turns;
  message public.messages;
begin
  select * into turn from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found then return null; end if;
  if not exists(select 1 from public.whatsapp_message_processing where whatsapp_message_id = p_wamid and queue_turn_id = p_turn)
    or not exists(select 1 from public.users_whatsapp where id = p_patient and tenant_id = turn.tenant_id and telefone = turn.contact_phone)
  then raise exception 'Invalid WhatsApp message scope'; end if;
  insert into public.messages(tenant_id, patient_id, texto, origin, whatsapp_inbound_id)
    values (turn.tenant_id, p_patient, p_text, 'user', p_wamid)
    on conflict (whatsapp_inbound_id) do nothing returning * into message;
  if found then
    update public.whatsapp_message_processing set patient_id = p_patient::text where whatsapp_message_id = p_wamid;
    return jsonb_build_object('inserted', true, 'message', to_jsonb(message) - 'whatsapp_inbound_id');
  end if;
  return jsonb_build_object('inserted', false);
end;
$$;

create or replace function public.finish_whatsapp_turn(
  p_turn uuid, p_lease uuid, p_outcomes jsonb, p_retry_seconds integer default null
)
returns boolean language plpgsql set search_path = public, pg_temp as $$
begin
  perform 1 from public.whatsapp_turns
    where id = p_turn and state = 'working' and lease_token = p_lease and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  if p_retry_seconds is not null then
    update public.whatsapp_turns set lease_token = null,
      lease_until = clock_timestamp() + least(greatest(p_retry_seconds, 1), 3600) * interval '1 second'
      where id = p_turn;
    return true;
  end if;

  update public.whatsapp_message_processing p
    set status = coalesce(outcome.status, 'failed'),
        last_error = case when outcome.wamid is null then 'queue_attempts_exhausted' else outcome.reason end,
        queue_payload = null, updated_at = clock_timestamp()
    from public.whatsapp_message_processing receipt
    left join jsonb_to_recordset(p_outcomes) as outcome(wamid text, status text, reason text)
      on outcome.wamid = receipt.whatsapp_message_id
    where p.id = receipt.id and p.queue_turn_id = p_turn;

  update public.whatsapp_turns set
    state = case when exists (
      select 1 from public.whatsapp_message_processing where queue_turn_id = p_turn and status = 'failed'
    ) then 'failed' else 'done' end,
    completed_at = clock_timestamp(), lease_token = null, lease_until = null
    where id = p_turn;
  return true;
end;
$$;

revoke all on function public.enqueue_whatsapp_events(jsonb), public.claim_whatsapp_turn(),
  public.renew_whatsapp_turn(uuid, uuid), public.store_whatsapp_inbound(uuid, uuid, text, bigint, text),
  public.finish_whatsapp_turn(uuid, uuid, jsonb, integer) from public, anon, authenticated;
grant execute on function public.enqueue_whatsapp_events(jsonb), public.claim_whatsapp_turn(),
  public.renew_whatsapp_turn(uuid, uuid), public.store_whatsapp_inbound(uuid, uuid, text, bigint, text),
  public.finish_whatsapp_turn(uuid, uuid, jsonb, integer) to service_role;

commit;
