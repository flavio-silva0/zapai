"use strict";
Object.assign(process.env, {
  NODE_ENV: "test",
  TEST_MODE: "true",
  USE_REAL_GEMINI: "false",
  JWT_SECRET: "isolated-admin-test-secret",
  SUPABASE_URL: "http://127.0.0.1/mock",
  SUPABASE_SERVICE_KEY: "mock",
  GEMINI_API_KEY: "mock",
});

const assert = require("node:assert/strict");
const db = require("../src/mocks/supabaseMock");
const { criarToken, credentialVersion } = require("../src/middleware/authMiddleware");
const { app } = require("../src/index");
const adminRouter = require("../src/routes/admin");

(async () => {
  db.reset();
  const { data: baseUser } = await db.from("users").select("*").eq("id", 1).single();
  const origUser = { ...baseUser };
  const token = criarToken({
    userId: 1,
    tenantId: 1,
    role: "owner",
    email: baseUser.email,
    credentialVersion: credentialVersion(baseUser.password_hash),
  });

  // SSRF unit checks
  const { normalizeSourceUrl, isBlockedIp } = adminRouter._internal;
  for (const bad of [
    "http://127.0.0.1/admin",
    "http://localhost:3001/health",
    "http://172.17.0.1/",
    "http://172.31.255.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "https://user:pass@example.com/",
    "ftp://example.com/file",
  ]) {
    assert.throws(() => normalizeSourceUrl(bad), `Deveria bloquear URL SSRF: ${bad}`);
  }
  assert.equal(normalizeSourceUrl("https://example.com/servicos"), "https://example.com/servicos");
  assert.equal(isBlockedIp("8.8.8.8"), false);
  assert.equal(isBlockedIp("172.20.10.5"), true);

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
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
    // 1. Prompt templates endpoint (19 templates, zero hardcoded "Sofia")
    assert.equal((await req("GET", "/api/admin/prompt-templates", undefined, null)).status, 401);
    const tplRes = await req("GET", "/api/admin/prompt-templates");
    assert.equal(tplRes.status, 200);
    assert.equal(tplRes.body.templates.length, 19);
    const dental = tplRes.body.templates.find((t) => t.id === "dental");
    assert.ok(dental && dental.niche === "dental");
    assert.ok(dental.placeholders.includes("NOME_ATENDENTE"));
    assert.equal(/Sofia/i.test(dental.content), false);

    // 2. RBAC: viewer bloqueado em sandbox, magic-setup e knowledge
    await db.from("users").update({ role: "viewer" }).eq("id", 1);
    assert.equal((await req("POST", "/api/admin/sandbox/chat", { prompt_text: "oi", mensagemUsuario: "oi" })).status, 403);
    assert.equal((await req("POST", "/api/admin/magic-setup", { formSetup: { resumo: "clinica" } })).status, 403);
    assert.equal((await req("POST", "/api/admin/knowledge", { texto: "conteudo" })).status, 403);

    // 3. RBAC: agent pode usar sandbox, mas NÃO pode alterar prompt ou base RAG
    await db.from("users").update({ role: "agent" }).eq("id", 1);
    assert.equal((await req("POST", "/api/admin/magic-setup", { formSetup: { resumo: "clinica" } })).status, 403);
    assert.equal((await req("PUT", "/api/admin/magic-setup/save", { prompt_text: "novo" })).status, 403);
    assert.equal((await req("POST", "/api/admin/knowledge", { texto: "conteudo" })).status, 403);
    assert.equal((await req("DELETE", "/api/admin/knowledge/1")).status, 403);
    const sandboxAgent = await req("POST", "/api/admin/sandbox/chat", { prompt_text: "Atendente", mensagemUsuario: "Oi" });
    assert.equal(sandboxAgent.status, 200);
    assert.ok(sandboxAgent.body.resposta);

    // 4. Owner consegue usar magic-setup, knowledge CRUD e SSRF retorna 403 via HTTP
    await db.from("users").update(origUser).eq("id", 1);
    const magic = await req("POST", "/api/admin/magic-setup", { formSetup: { nomeAgente: "Ana", resumo: "Clínica odontológica." } });
    assert.equal(magic.status, 200);
    assert.ok("promptGerado" in magic.body);

    const saveMagic = await req("PUT", "/api/admin/magic-setup/save", { prompt_text: "Prompt oficial", bot_name: "Ana" });
    assert.equal(saveMagic.status, 200);

    const ssrfHttp = await req("POST", "/api/admin/knowledge", { tipo: "url", url: "http://172.17.0.1/secret" });
    assert.equal(ssrfHttp.status, 403);

    const kbAdd = await req("POST", "/api/admin/knowledge", { tipo: "texto", texto: "Atendemos de segunda a sexta das 8h às 18h." });
    assert.equal(kbAdd.status, 201);
    assert.equal(kbAdd.body.chunksIngested, 1);

    const kbList = await req("GET", "/api/admin/knowledge");
    assert.equal(kbList.status, 200);
    assert.equal(kbList.body.length, 1);

    const kbUpd = await req("PUT", `/api/admin/knowledge/${kbList.body[0].id}`, { content: "Horário atualizado: 9h às 19h." });
    assert.equal(kbUpd.status, 200);

    const kbDel = await req("DELETE", `/api/admin/knowledge/${kbList.body[0].id}`);
    assert.equal(kbDel.status, 200);

    console.log("Admin routes passed: 19 templates, RBAC (viewer/agent/owner), SSRF IP/DNS guards, sandbox, magic-setup and RAG CRUD.");
  } finally {
    await db.from("users").update(origUser).eq("id", 1);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
