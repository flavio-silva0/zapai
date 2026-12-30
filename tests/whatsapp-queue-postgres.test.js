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
      create table tenants (id uuid primary key, phone_number_id text unique);
      create table users_whatsapp (id bigint primary key, tenant_id uuid, telefone text, is_ai_active boolean default true);
      create table messages (id bigint generated always as identity primary key, tenant_id uuid, patient_id bigint, texto text, origin text);
    `);
    await db.query("insert into tenants values ($1,'wa-1'),($2,'wa-2')", [tenant, otherTenant]);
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
    assert.deepEqual((await claim()).events.map(e => e.message.id), ["next"]);
    assert.equal(await enqueue(event("a")), 0);
    await db.exec("set role anon");
    await assert.rejects(claim(), /permission denied/);
    await assert.rejects(enqueue(event("anon")), /permission denied/);
    console.log("WhatsApp queue PostgreSQL checks passed.");
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
