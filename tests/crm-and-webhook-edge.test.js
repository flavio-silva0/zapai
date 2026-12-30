"use strict";
Object.assign(process.env, {
  NODE_ENV: "test",
  TEST_MODE: "true",
  USE_REAL_GEMINI: "false",
  JWT_SECRET: "isolated-crm-webhook-secret",
  SUPABASE_URL: "http://127.0.0.1/mock",
  SUPABASE_SERVICE_KEY: "mock",
  GEMINI_API_KEY: "mock",
  META_APP_SECRET: "",
  DEBOUNCE_MS: "10",
  DELAY_MINIMO_MS: "0",
  DELAY_MAXIMO_MS: "0",
  DELAY_ENTRE_MENSAGENS_MIN_MS: "0",
  DELAY_ENTRE_MENSAGENS_MAX_MS: "0",
});

const assert = require("node:assert/strict");
const axios = require("axios");
const db = require("../src/mocks/supabaseMock");
const { criarToken, credentialVersion } = require("../src/middleware/authMiddleware");
const { app, clearTestState } = require("../src/index");
const { DEFAULT_AI_FALLBACK } = require("../src/utils/aiMessageSafety");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWebhookPayload(messageObj) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: "TEST_PHONE_ID" },
              contacts: [{ profile: { name: "Cliente Edge" } }],
              messages: [messageObj],
            },
          },
        ],
      },
    ],
  };
}

(async () => {
  clearTestState();
  db.reset();
  const { data: baseUser } = await db.from("users").select("*").eq("id", 1).single();
  const token = criarToken({
    userId: 1,
    tenantId: 1,
    role: "owner",
    email: baseUser.email,
    credentialVersion: credentialVersion(baseUser.password_hash),
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, path, body, auth = token) => {
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${auth}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: parsed };
  };

  try {
    // 1. POST /api/patients normaliza telefone BR e valida inválidos
    assert.equal((await req("POST", "/api/patients", { telefone: "abc", nome: "Ruim" })).status, 400);
    const created = await req("POST", "/api/patients", { telefone: "7388066822", nome: "Maria BR" });
    assert.equal(created.status, 201);
    assert.equal(created.body.telefone, "5573988066822");

    // 2. DELETE /api/patients/:id exclui messages por patient_id e funciona com UUID sem virar NaN
    const uuidId = "550e8400-e29b-41d4-a716-446655440000";
    await db.from("users_whatsapp").insert({
      id: uuidId,
      tenant_id: 1,
      telefone: "5511977771111",
      nome: "Contato UUID",
      ai_memory: {
        ai_insights: { summary: "CRM intacto" },
        tags: ["vip"],
        notes: "Nota privada",
      },
    });
    await db.from("messages").insert({ patient_id: uuidId, tenant_id: 1, texto: "Oi", origin: "user" });
    const delUuid = await req("DELETE", `/api/patients/${uuidId}`);
    assert.equal(delUuid.status, 200);
    assert.equal(delUuid.body.id, uuidId);
    assert.equal(db.messages.some((m) => m.patient_id === uuidId), false, "messages devem ser deletadas via patient_id");
    assert.equal((await req("DELETE", `/api/patients/${uuidId}`)).status, 404);

    // 3. GET /api/stats funciona sem expor ai_memory
    const stats = await req("GET", "/api/stats");
    assert.equal(stats.status, 200);
    assert.ok(stats.body.usage);

    // 4. Reação e Figurinha não acionam Gemini nem enviam resposta
    clearTestState();
    db.reset();
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({ id: "react-1", from: "5511999991111", type: "reaction", reaction: { emoji: "👍" } }), null);
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({ id: "stick-1", from: "5511999991111", type: "sticker", sticker: { id: "stk-1" } }), null);
    await wait(60);
    assert.equal(global.__testState__.geminiCalls.length, 0);
    assert.equal(global.__testState__.sentMessages.length, 0);

    // 5. Mensagens interativas e localização são processadas naturalmente
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({
      id: "loc-1",
      from: "5511999991111",
      type: "location",
      location: { name: "Praça da Sé", address: "Centro, SP", latitude: -23.55, longitude: -46.63 },
    }), null);
    await wait(60);
    assert.equal(global.__testState__.sentMessages.length, 1);

    // 6. Duas mídias seguidas sem legenda em <25s (mediaIds diferentes) NÃO podem ser descartadas como turno duplicado
    clearTestState();
    db.reset();
    const origAxiosGet = axios.get;
    axios.get = async (url) => {
      if (String(url).includes("media-img-")) {
        return { data: { url: "https://cdn.meta.mock/img.jpg", file_size: 1024, mime_type: "image/jpeg" } };
      }
      return { data: Buffer.from("fake-jpeg-bytes") };
    };
    try {
      await req("POST", "/webhook/whatsapp", makeWebhookPayload({
        id: "img-msg-1",
        from: "5511999992222",
        type: "image",
        image: { id: "media-img-1" },
      }), null);
      await wait(80);
      await req("POST", "/webhook/whatsapp", makeWebhookPayload({
        id: "img-msg-2",
        from: "5511999992222",
        type: "image",
        image: { id: "media-img-2" },
      }), null);
      await wait(120);
      assert.equal(global.__testState__.sentMessages.length, 2, "segunda mídia em <25s com mediaId distinto não pode ser descartada");
    } finally {
      axios.get = origAxiosGet;
    }

    // 7. Webhook statuses ('sent'/'delivered'/'read') não corrompe status 'answered'
    await db.from("whatsapp_message_processing").insert({ whatsapp_message_id: "wamid.out.1", status: "answered" });
    const stRes = await req("POST", "/webhook/whatsapp", {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ value: { statuses: [{ id: "wamid.out.1", status: "read" }] } }] }],
    }, null);
    assert.equal(stRes.status, 200);
    assert.equal(db.whatsapp_message_processing.find((r) => r.whatsapp_message_id === "wamid.out.1").status, "answered");

    // 8. Cota esgotada (__QUOTA__) NÃO envia DEFAULT_AI_FALLBACK ao cliente final no WhatsApp
    clearTestState();
    db.reset();
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({
      id: "quota-1",
      from: "5511999993333",
      type: "text",
      text: { body: "__QUOTA__ quero saber preços" },
    }), null);
    await wait(70);
    assert.equal(global.__testState__.sentMessages.length, 0, "estouro de cota não deve enviar DEFAULT_AI_FALLBACK ao WhatsApp");
    assert.equal(DEFAULT_AI_FALLBACK.length > 0, true);
    const blocked = db.whatsapp_message_processing.find(row => row.whatsapp_message_id === "quota-1");
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.last_error, "ai_blocked:limit_or_inactive");
    await db.from("whatsapp_message_processing").insert({
      status: "failed", tenant_id: 2, patient_id: 999, whatsapp_message_id: "quota-other",
      updated_at: new Date().toISOString(), last_error: "ai_blocked:control_unavailable",
    });
    const alerts = await req("GET", "/api/notifications");
    assert.equal(alerts.status, 200);
    const blockAlerts = alerts.body.notifications.filter(alert => alert.id.startsWith("alert:ai_block:"));
    assert.equal(blockAlerts.length, 1);
    assert.equal(blockAlerts[0].patient_id, blocked.patient_id);
    assert.match(blockAlerts[0].href, /patientId=/);

    clearTestState(); // Simula novo processo sem cache de IDs.
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({
      id: "quota-1", from: "5511999993333", type: "text", text: { body: "__QUOTA__ quero saber preços" },
    }), null);
    await wait(70);
    assert.equal(global.__testState__.geminiCalls.length, 0);
    assert.equal(db.messages.filter(row => row.patient_id === blocked.patient_id).length, 1);

    // 9. Preservação de campos do CRM em ai_memory ao atualizar conversation_facts
    clearTestState();
    db.reset();
    await db.from("users_whatsapp").insert({
      id: 77,
      tenant_id: 1,
      telefone: "5511999994444",
      nome: "Lead CRM",
      ai_memory: {
        ai_insights: { summary: "Não apagar" },
        tags: ["quente"],
        notes: "Cliente pediu retorno sexta",
      },
    });
    await req("POST", "/webhook/whatsapp", makeWebhookPayload({
      id: "mem-1",
      from: "5511999994444",
      type: "text",
      text: { body: "Quero saber sobre horários disponíveis" },
    }), null);
    await wait(80);
    const updatedContact = db.users_whatsapp.find((p) => p.id === 77);
    assert.equal(updatedContact.ai_memory.ai_insights.summary, "Não apagar");
    assert.deepEqual(updatedContact.ai_memory.tags, ["quente"]);
    assert.equal(updatedContact.ai_memory.notes, "Cliente pediu retorno sexta");

    // 10. Fallback transparente de patients_status_kanban_check (23514) para Finalizado/Convertido/Resolvido e limpeza ao voltar para base stage
    const origFrom = db.from;
    db.from = function (table) {
      const builder = origFrom.call(this, table);
      if (table === "users_whatsapp") {
        const origUpdate = builder.update;
        builder.update = function (payload) {
          if (payload && ["Finalizado", "Convertido", "Resolvido"].includes(payload.status_kanban)) {
            const err23514 = Object.assign(
              new Error('new row for relation "users_whatsapp" violates check constraint "patients_status_kanban_check"'),
              { code: "23514" }
            );
            const errChain = {
              eq: () => errChain,
              select: () => errChain,
              single: async () => ({ data: null, error: err23514 }),
              then: (res, rej) => Promise.resolve({ data: null, error: err23514 }).then(res, rej),
            };
            return errChain;
          }
          return origUpdate.call(this, payload);
        };
      }
      return builder;
    };
    try {
      const putStatus = await req("PUT", "/api/patients/77/status", { status_kanban: "Finalizado" });
      assert.equal(putStatus.status, 200);
      assert.equal(putStatus.body.status_kanban, "Finalizado");
      assert.equal(putStatus.body.ai_memory.kanban_stage_override, "Finalizado");
      assert.equal(putStatus.body.ai_memory.notes, "Cliente pediu retorno sexta");

      const listHydrated = await req("GET", "/api/patients");
      assert.equal(listHydrated.status, 200);
      assert.equal(listHydrated.body.find((p) => p.id === 77).status_kanban, "Finalizado");

      const oneHydrated = await req("GET", "/api/patients/77");
      assert.equal(oneHydrated.status, 200);
      assert.equal(oneHydrated.body.status_kanban, "Finalizado");

      const putConv = await req("PUT", "/api/patients/77", { status_kanban: "Convertido", nome: "Lead VIP" });
      assert.equal(putConv.status, 200);
      assert.equal(putConv.body.status_kanban, "Convertido");
      assert.equal(putConv.body.nome, "Lead VIP");
      assert.equal(putConv.body.ai_memory.kanban_stage_override, "Convertido");

      const backToBase = await req("PUT", "/api/patients/77/status", { status_kanban: "Novo" });
      assert.equal(backToBase.status, 200);
      assert.equal(backToBase.body.status_kanban, "Novo");
      assert.equal("kanban_stage_override" in (backToBase.body.ai_memory || {}), false);
    } finally {
      db.from = origFrom;
    }

    console.log("CRM & Webhook edge tests passed ✅");
  } finally {
    clearTestState();
    db.reset();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
