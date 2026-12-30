"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");

(async () => {
  const db = new PGlite();
  const tenant = "00000000-0000-0000-0000-000000000001";
  const otherTenant = "00000000-0000-0000-0000-000000000002";
  const phone = "5511955555555";
  const value = async (sql, params) => (await db.query(sql, params)).rows[0].value;
  const enqueue = (...events) => value("select enqueue_whatsapp_events($1) as value", [JSON.stringify(events)]);
  const claim = () => value("select claim_whatsapp_turn() as value");
  const event = (id, channel = "wa-1", debounce = 0) => ({
    channel, phone, debounce_ms: debounce, payload: { message: { id, text: { body: id } } },
  });
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table tenants (id uuid primary key, phone_number_id text unique,
        is_ai_active boolean default true, status text default 'ativo', trial_ends_at timestamptz);
      create table users_whatsapp (id bigint primary key, tenant_id uuid, telefone text, is_ai_active boolean default true);
      create table messages (id bigint generated always as identity primary key, tenant_id uuid, patient_id bigint, texto text, origin text);
    `);
    await db.query("insert into tenants(id,phone_number_id) values ($1,'wa-1'),($2,'wa-2')", [tenant, otherTenant]);
    await db.query("insert into users_whatsapp(id,tenant_id,telefone) values (1,$1,$3),(2,$2,$3)", [tenant, otherTenant, phone]);
    await db.exec(fs.readFileSync(require.resolve("../scripts/migration-whatsapp-idempotency.sql"), "utf8"));
    const migration = fs.readFileSync(require.resolve("../scripts/migration-whatsapp-durable-inbox.sql"), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    try {
      await enqueue(event("rolled-back"), event(null));
      assert.fail("invalid batch must not commit");
    } catch (error) {
      assert.equal(error.code, "23502");
    }
    assert.equal(await claim(), null);
    assert.equal(await enqueue(event("b", "wa-1", 10000), event("a")), 2);
    assert.equal(await enqueue(event("b"), event("ignored", "unassigned")), 0);
    assert.equal(await claim(), null);
    await db.exec("update whatsapp_turns set available_at = now()");
    const first = await claim();
    assert.deepEqual(first.events.map(e => e.message.id), ["b", "a"]);
    assert.equal(first.tenant_id, tenant);
    assert.equal(await enqueue(event("next")), 1);
    assert.equal(await claim(), null, "working contact must block a newer turn");
    assert.equal(await enqueue(event("other", "wa-2")), 1);
    const independent = await claim();
    assert.equal(independent.tenant_id, otherTenant);

    const store = (turn, patient = 1) => value("select store_whatsapp_inbound($1,$2,'b',$3,'pedido') as value",
      [turn.id, turn.lease_token, patient]);
    assert.equal((await store(first)).inserted, true);
    await assert.rejects(store(first, 2), /Invalid WhatsApp message scope/);
    await db.query("update whatsapp_turns set lease_until=now()-interval '1 second' where id=$1", [first.id]);
    const recovered = await claim();
    assert.equal(recovered.id, first.id);
    assert.notEqual(recovered.lease_token, first.lease_token);
    assert.equal(recovered.attempts, 2);
    assert.equal(await store(first), null);
    assert.equal((await store(recovered)).inserted, false);
    assert.equal(await value("select renew_whatsapp_turn($1,$2) as value", [first.id, first.lease_token]), false);
    const outcomes = JSON.stringify([{ wamid: "b", status: "answered" }, { wamid: "a", status: "failed", reason: "test" }]);
    const finish = turn => value("select finish_whatsapp_turn($1,$2,$3) as value", [turn.id, turn.lease_token, outcomes]);
    assert.equal(await finish(first), false);
    assert.equal(await finish(recovered), true);
    assert.equal(await value("select count(*)::int as value from messages"), 1);
    const rows = (await db.query("select whatsapp_message_id, status, last_error, queue_payload from whatsapp_message_processing where queue_turn_id=$1 order by whatsapp_message_id", [first.id])).rows;
    assert.deepEqual(rows, [
      { whatsapp_message_id: "a", status: "failed", last_error: "test", queue_payload: null },
      { whatsapp_message_id: "b", status: "answered", last_error: null, queue_payload: null },
    ]);
    const next = await claim();
    assert.deepEqual(next.events.map(e => e.message.id), ["next"]);
    assert.equal(await enqueue(event("a")), 0);

    const outboxMigration = fs.readFileSync(require.resolve("../scripts/migration-whatsapp-durable-outbox.sql"), "utf8");
    await db.exec(outboxMigration);
    await db.exec(outboxMigration);
    const stage = (turn, patient, channel, texts) => value("select stage_whatsapp_reply($1,$2,$3,$4,$5,'[]') as value",
      [turn.id, turn.lease_token, patient, channel, JSON.stringify(texts)]);
    const begin = turn => value("select begin_whatsapp_send($1,$2) as value", [turn.id, turn.lease_token]);
    const checkpoint = (turn, id, wamid, retry = null, reason = null) => value(
      "select checkpoint_whatsapp_send($1,$2,$3,$4,$5,$6) as value", [turn.id, turn.lease_token, id, wamid, retry, reason]);
    const status = (channel, id, wamid, state) => value(
      "select record_whatsapp_delivery($1,$2,$3,$4,null) as value", [channel, id, wamid, state]);
    const reserveManual = (patient, account, channel, key, body) => value(
      "select reserve_whatsapp_manual_send($1,$2,$3,$4,$5) as value", [patient, account, key, channel, body]);

    assert.equal(await stage(next, 1, "wa-1", ["primeiro", "segundo", "terceiro"]), true);
    assert.equal(await stage(next, 1, "wa-1", ["não substituir"]), true);
    const part1 = await begin(next);
    assert.equal(part1.body, "primeiro");
    assert.equal(await status("wa-2", part1.id, "out-1", "read"), null, "wrong channel");
    assert.equal((await checkpoint(next, part1.id, "out-1")).message.texto, "primeiro");
    assert.equal((await status("wa-1", null, "out-1", "read")).accepted, true);
    await status("wa-1", null, "out-1", "sent");
    assert.equal(await value("select delivery_status as value from whatsapp_outbox where id=$1", [part1.id]), "read");
    const part2 = await begin(next);
    assert.equal(part2.body, "segundo");
    assert.equal((await checkpoint(next, part2.id, null, 10, "meta_rate_limit")).retry, true);
    assert.equal((await begin(next)).action, "wait");
    await db.query("update whatsapp_outbox set ready_at=now() where id=$1", [part2.id]);
    await db.query("update whatsapp_turns set lease_until=now()-interval '1 second' where id=$1", [next.id]);
    const resumed = await claim();
    assert.equal(resumed.id, next.id);
    assert.equal(await begin(next), null);
    assert.deepEqual(await begin(resumed), { ...part2, attempts: 2 });
    assert.equal((await status("wa-1", part2.id, "out-2", "delivered")).message.texto, "segundo");
    assert.deepEqual(await checkpoint(resumed, part2.id, "out-2"), { accepted: true });
    assert.equal(await value("select count(*)::int as value from messages where origin='bot'"), 2);
    const manualKey = "00000000-0000-0000-0000-000000000099";
    const manual = await reserveManual(1, tenant, "wa-1", manualKey, "Olá, sou o atendente.");
    assert.equal(manual.action, "send");
    assert.deepEqual(await begin(resumed), { action: "stop", reason: "human_takeover" });
    assert.equal(await value("select state as value from whatsapp_outbox where turn_id=$1 and part=3", [next.id]), "cancelled");
    assert.equal((await reserveManual(1, tenant, "wa-1", manualKey, "Olá, sou o atendente.")).action, "waiting");
    assert.equal(await value("select checkpoint_whatsapp_manual_send($1,$2,'manual-1',null,null) as value", [otherTenant, manual.id]), null);
    const confirmed = await value("select checkpoint_whatsapp_manual_send($1,$2,'manual-1',null,null) as value", [tenant, manual.id]);
    assert.equal(confirmed.message.origin, "human");
    assert.deepEqual(await reserveManual(1, tenant, "wa-1", manualKey, "Olá, sou o atendente."),
      { action: "accepted", message: confirmed.message });
    assert.equal((await reserveManual(1, tenant, "wa-1", manualKey, "Outra mensagem.")).action, "conflict");

    assert.equal(await stage(independent, 2, "wa-2", ["ambíguo", "posterior"]), true);
    const ambiguous = await begin(independent);
    assert.equal((await reserveManual(2, otherTenant, "wa-2", manualKey, "Atendimento humano.")).action, "waiting");
    assert.equal((await begin(independent)).action, "wait");
    await db.query("update whatsapp_outbox set confirmation_until=now()-interval '1 second' where id=$1", [ambiguous.id]);
    assert.deepEqual(await begin(independent), { action: "stop", reason: "meta_acceptance_unknown" });
    assert.equal(await value("select state as value from whatsapp_outbox where id=$1", [ambiguous.id]), "unknown");
    assert.equal((await status("wa-2", ambiguous.id, "out-late", "sent")).message.texto, "ambíguo");
    assert.equal(await value("select count(*)::int as value from messages where origin='bot'"), 3);
    await db.exec("set role anon");
    await assert.rejects(claim(), /permission denied/);
    await assert.rejects(enqueue(event("anon")), /permission denied/);
    await assert.rejects(status("wa-2", ambiguous.id, "out-late", "sent"), /permission denied/);
    console.log("WhatsApp queue PostgreSQL checks passed.");
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
