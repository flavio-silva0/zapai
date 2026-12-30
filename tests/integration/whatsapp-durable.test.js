"use strict";
Object.assign(process.env, {
  NODE_ENV: "test", TEST_MODE: "true", USE_REAL_GEMINI: "false",
  SUPABASE_URL: "http://127.0.0.1/mock", SUPABASE_SERVICE_KEY: "mock", GEMINI_API_KEY: "mock",
  JWT_SECRET: "isolated-whatsapp-durable-secret", META_APP_SECRET: "", WHATSAPP_DURABLE_QUEUE: "true",
  DEBOUNCE_MS: "0", DELAY_MINIMO_MS: "0", DELAY_MAXIMO_MS: "0", DELAY_ENTRE_MENSAGENS_MIN_MS: "0", DELAY_ENTRE_MENSAGENS_MAX_MS: "0",
});
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");
const mock = require("../../src/mocks/supabaseMock");
const { criarToken, credentialVersion } = require("../../src/middleware/authMiddleware");
const { app, processNextWhatsAppTurn, clearTestState } = require("../../src/index");

(async () => {
  const db = new PGlite();
  const originalRpc = mock.rpc;
  const tenant = "00000000-0000-0000-0000-000000000042";
  const channel = "tenant-a-whatsapp";
  const phone = "5511955555555";
  const sql = {
    enqueue_whatsapp_events: "select enqueue_whatsapp_events($1) as result",
    claim_whatsapp_turn: "select claim_whatsapp_turn() as result",
    renew_whatsapp_turn: "select renew_whatsapp_turn($1,$2) as result",
    store_whatsapp_inbound: "select store_whatsapp_inbound($1,$2,$3,$4,$5) as result",
    finish_whatsapp_turn: "select finish_whatsapp_turn($1,$2,$3,$4) as result",
    stage_whatsapp_reply: "select stage_whatsapp_reply($1,$2,$3,$4,$5,$6) as result",
    begin_whatsapp_send: "select begin_whatsapp_send($1,$2) as result",
    checkpoint_whatsapp_send: "select checkpoint_whatsapp_send($1,$2,$3,$4,$5,$6) as result",
    record_whatsapp_delivery: "select record_whatsapp_delivery($1,$2,$3,$4,$5) as result",
    reserve_whatsapp_manual_send: "select reserve_whatsapp_manual_send($1,$2,$3,$4,$5) as result",
    checkpoint_whatsapp_manual_send: "select checkpoint_whatsapp_manual_send($1,$2,$3,$4,$5) as result",
  };
  let refuseEnqueue = true;
  let loseCheckpoint = true;
  let releaseEnqueue;
  let notifyEnqueue;
  const entered = new Promise(resolve => { notifyEnqueue = resolve; });
  const gate = new Promise(resolve => { releaseEnqueue = resolve; });
  let server;
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table tenants(id uuid primary key, phone_number_id text unique,
        is_ai_active boolean default true, status text default 'ativo', trial_ends_at timestamptz);
      create table users_whatsapp(id bigint primary key, tenant_id uuid, telefone text, is_ai_active boolean default true);
      create table messages(id bigint generated always as identity primary key, tenant_id uuid, patient_id bigint, texto text, origin text);
    `);
    await db.query("insert into tenants(id,phone_number_id) values ($1,$2)", [tenant, channel]);
    await db.query("insert into users_whatsapp values (42,$1,$2,true)", [tenant, phone]);
    for (const migration of ["whatsapp-idempotency", "whatsapp-durable-inbox", "whatsapp-durable-outbox"]) {
      await db.exec(fs.readFileSync(require.resolve(`../../scripts/migration-${migration}.sql`), "utf8"));
    }
    mock.tenants.push({ id: tenant, status: "ativo", is_ai_active: true, phone_number_id: channel });
    mock.users_whatsapp.push({
      id: 42, tenant_id: tenant, telefone: phone, nome: "Contato", is_ai_active: true,
      tenants: { id: tenant, phone_number_id: channel, wa_access_token: "mock-channel-token" },
    });
    mock.users.push({ id: 42, tenant_id: tenant, role: "owner", is_active: true, password_hash: "mock-hash" });
    mock.rpc = async (name, args) => {
      if (!(name in sql)) return originalRpc(name, args);
      if (name === "enqueue_whatsapp_events") {
        if (refuseEnqueue) return { error: { code: "test-unavailable" } };
        notifyEnqueue();
        await gate;
      }
      if (name === "checkpoint_whatsapp_send" && loseCheckpoint) {
        loseCheckpoint = false;
        return { error: { code: "test-checkpoint-lost" } };
      }
      const values = Object.values(args || {}).map(value => Array.isArray(value) ? JSON.stringify(value) : value);
      const { rows } = await db.query(sql[name], values);
      return { data: rows[0].result };
    };
    clearTestState();
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/webhook/whatsapp`;
    const post = changes => fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{
        value: { metadata: { phone_number_id: channel }, ...changes },
      }] }] }),
    });
    const inbound = { messages: [{ id: "test-inbound", from: phone, type: "text", text: { body: "Pode explicar os serviços?" } }] };
    assert.equal((await post(inbound)).status, 503);
    assert.equal(await processNextWhatsAppTurn(), false);
    refuseEnqueue = false;
    const waiting = post(inbound);
    await entered;
    assert.equal(await Promise.race([waiting.then(() => "acked"), new Promise(r => setTimeout(() => r("pending"), 30))]), "pending");
    releaseEnqueue();
    assert.equal((await waiting).status, 200);
    assert.equal((await post(inbound)).status, 200);
    assert.equal(global.__testState__.geminiCalls.length, 0);

    assert.equal(await processNextWhatsAppTurn(), true);
    assert.equal(global.__testState__.sentMessages.length, 1);
    const outgoing = (await db.query("select id,state from whatsapp_outbox")).rows[0];
    assert.equal(outgoing.state, "sending");
    await db.exec("update whatsapp_turns set lease_until=now()-interval '1 second' where state='working'");
    assert.equal(await processNextWhatsAppTurn(), true);
    assert.equal(global.__testState__.sentMessages.length, 1, "ambiguous acceptance must not be replayed");
    const wamid = `wamid.test.${outgoing.id}`;
    const delivery = { statuses: [{ id: wamid, status: "delivered", biz_opaque_callback_data: `zapai:${outgoing.id}` }] };
    assert.equal((await post(delivery)).status, 200);
    assert.equal((await post(delivery)).status, 200);
    await db.exec("update whatsapp_turns set lease_until=now()-interval '1 second' where state='working'");
    assert.equal(await processNextWhatsAppTurn(), true);
    assert.equal(await processNextWhatsAppTurn(), false);
    assert.equal(global.__testState__.geminiCalls.length, 1);
    const persisted = (await db.query("select origin from messages order by id")).rows;
    assert.deepEqual(persisted, [{ origin: "user" }, { origin: "bot" }]);
    assert.deepEqual((await db.query("select status,queue_payload from whatsapp_message_processing")).rows,
      [{ status: "answered", queue_payload: null }]);
    const token = criarToken({ userId: 42, tenantId: tenant, credentialVersion: credentialVersion("mock-hash") });
    const manualSend = texto => fetch(`http://127.0.0.1:${server.address().port}/api/patients/42/send`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ texto, requestId: "00000000-0000-0000-0000-000000000099" }),
    });
    const manual = await manualSend("Mensagem da equipe");
    assert.equal(manual.status, 200);
    const manualMessage = await manual.json();
    assert.equal(manualMessage.origin, "human");
    assert.deepEqual(await (await manualSend("Mensagem da equipe")).json(), manualMessage);
    assert.equal((await manualSend("Outra mensagem")).status, 409);
    assert.equal(global.__testState__.sentMessages.length, 2);
    assert.equal((await db.query("select is_ai_active from users_whatsapp where id=42")).rows[0].is_ai_active, false);
    console.log("Durable WhatsApp integration passed: pre-ACK commit, lost checkpoint, reconciliation and restart.");
  } finally {
    releaseEnqueue();
    mock.rpc = originalRpc;
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
