"use strict";
Object.assign(process.env, {
  NODE_ENV: "test",
  TEST_MODE: "true",
  USE_REAL_GEMINI: "false",
  JWT_SECRET: "isolated-auth-test-secret",
  SUPABASE_URL: "http://127.0.0.1/mock",
  SUPABASE_SERVICE_KEY: "mock",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig",
  GEMINI_API_KEY: "mock",
});
delete process.env.AUTH_REDIRECT_URL;

const assert = require("node:assert/strict");
const express = require("express");
const db = require("../src/mocks/supabaseMock");
const regHelper = require("../src/utils/registration");
const { criarToken, credentialVersion } = require("../src/middleware/authMiddleware");
const { app } = require("../src/index");

(async () => {
  db.reset();
  const { data: baseUser } = await db.from("users").select("*").eq("id", 1).single();
  const origUser = { ...baseUser };
  const origAuthClient = regHelper.authClient;

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, path, body, token = null) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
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
    // 1. Login funciona mesmo sem AUTH_REDIRECT_URL definido
    let signInCalls = 0;
    let authPassword = "OldPassword123";
    regHelper.authClient = ({ requireRedirect = true } = {}) => {
      if (requireRedirect && !process.env.AUTH_REDIRECT_URL) {
        throw Object.assign(new Error("Missing redirect"), { statusCode: 503 });
      }
      return {
        auth: {
          signInWithPassword: async ({ password }) => {
            signInCalls++;
            if (password !== authPassword) return { data: { user: null }, error: { message: "Invalid" } };
            return { data: { user: { id: "auth-uuid-1", email_confirmed_at: "2026-01-01" } }, error: null };
          },
          signUp: async () => ({ data: { user: { id: "new-auth-1", identities: [{}] } }, error: null }),
        },
      };
    };

    await db.from("users").update({ auth_user_id: "auth-uuid-1", password_hash: "supabase:init" }).eq("id", 1);
    const loginRes = await req("POST", "/api/auth/login", { email: origUser.email, password: authPassword });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.body.token);
    assert.ok(signInCalls >= 1);

    // 2. change-password exige >=10 chars com letra e número e atualiza conta supabase-managed
    const weakRes = await req("POST", "/api/auth/change-password", { senhaAtual: authPassword, novaSenha: "short1" }, loginRes.body.token);
    assert.equal(weakRes.status, 400);

    const wrongCur = await req("POST", "/api/auth/change-password", { senhaAtual: "WrongPass123", novaSenha: "NewPassword123" }, loginRes.body.token);
    assert.equal(wrongCur.status, 401);

    const chgRes = await req("POST", "/api/auth/change-password", { senhaAtual: authPassword, novaSenha: "NewPassword123" }, loginRes.body.token);
    assert.equal(chgRes.status, 200);
    assert.ok(chgRes.body.token);

    // Token antigo foi revogado após troca de senha; token novo continua válido
    assert.equal((await req("GET", "/api/auth/me", undefined, loginRes.body.token)).status, 401);
    const meRes = await req("GET", "/api/auth/me", undefined, chgRes.body.token);
    assert.equal(meRes.status, 200);

    // Verifica que /me e /login selecionam max_leads, is_ai_active e respeitam max_leads customizado em tenant.usage
    await db.from("tenants").update({ plan: "enterprise", max_leads: 850, is_ai_active: false }).eq("id", 1);
    const origFrom = db.from;
    db.from = function (table) {
      const builder = origFrom.call(this, table);
      if (table === "tenants") {
        const origSelect = builder.select;
        builder.select = function (cols, opts) {
          const sel = origSelect.call(this, cols, opts);
          if (typeof cols === "string" && cols !== "*") {
            const wanted = cols.split(",").map((c) => c.trim()).filter(Boolean);
            const filterCols = (row) => row ? Object.fromEntries(wanted.map((k) => [k, row[k]])) : row;
            const origSingle = sel.single;
            const origMaybe = sel.maybeSingle;
            sel.single = async () => {
              const r = await origSingle.call(sel);
              return { ...r, data: filterCols(r.data) };
            };
            sel.maybeSingle = async () => {
              const r = await origMaybe.call(sel);
              return { ...r, data: filterCols(r.data) };
            };
          }
          return sel;
        };
      }
      return builder;
    };
    try {
      const meCustom = await req("GET", "/api/auth/me", undefined, chgRes.body.token);
      assert.equal(meCustom.status, 200);
      assert.equal(meCustom.body.tenant.max_leads, 850);
      assert.equal(meCustom.body.tenant.is_ai_active, false);
      assert.equal(meCustom.body.tenant.usage.maxLeads, 850);

      const loginCustom = await req("POST", "/api/auth/login", { email: origUser.email, password: authPassword });
      assert.equal(loginCustom.status, 200);
      assert.equal(loginCustom.body.tenant.max_leads, 850);
      assert.equal(loginCustom.body.tenant.is_ai_active, false);
      assert.equal(loginCustom.body.tenant.usage.maxLeads, 850);
    } finally {
      db.from = origFrom;
    }

    // 3. Tenant pausado: libera /api/auth/me, /api/auth/profile, /api/notifications, /api/billing/*; retorna 402 SUBSCRIPTION_PAUSED nas operacionais
    await db.from("tenants").update({ status: "pausado" }).eq("id", 1);
    assert.equal((await req("GET", "/api/auth/me", undefined, chgRes.body.token)).status, 200);
    assert.equal((await req("GET", "/api/notifications", undefined, chgRes.body.token)).status, 200);
    assert.equal((await req("GET", "/api/billing/subscription", undefined, chgRes.body.token)).status, 200);
    const pausedPatients = await req("GET", "/api/patients", undefined, chgRes.body.token);
    assert.equal(pausedPatients.status, 402);
    assert.equal(pausedPatients.body.code, "SUBSCRIPTION_PAUSED");

    // 4. Tenant cancelado bloqueia acesso com 401/403
    await db.from("tenants").update({ status: "cancelado" }).eq("id", 1);
    assert.equal((await req("GET", "/api/billing/subscription", undefined, chgRes.body.token)).status, 401);
    assert.equal((await req("POST", "/api/auth/login", { email: origUser.email, password: authPassword })).status, 403);

    // 5. Propagação de plan opcional no /api/auth/register
    process.env.AUTH_REDIRECT_URL = "https://app.zapai.test/auth/confirmacao";
    const regRouter = require("../src/routes/registration");
    const regApp = express();
    regApp.use(express.json());
    regApp.use("/api/auth", regRouter);
    const regSrv = regApp.listen(0, "127.0.0.1");
    await new Promise((r) => regSrv.once("listening", r));
    try {
      const regRes = await fetch(`http://127.0.0.1:${regSrv.address().port}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "novo@clinica.com.br",
          password: "Password1234",
          nome: "Dra Maria Silva",
          cpf: "52998224725",
          phone: "11999998888",
          birthDate: "1990-01-01",
          cep: "01001000",
          street: "Rua A",
          number: "10",
          district: "Centro",
          city: "São Paulo",
          state: "SP",
          businessName: "Clínica Nova",
          nicho: "dental",
          plan: "growth",
          acceptPrivacy: true,
        }),
      });
      assert.equal(regRes.status, 202);
      const savedReg = db.account_registrations.find((r) => r.auth_user_id === "new-auth-1");
      assert.equal(savedReg?.profile?.plan, "growth");
    } finally {
      regSrv.closeAllConnections?.();
      await new Promise((r) => regSrv.close(r));
    }

    console.log("Auth routes passed: login without AUTH_REDIRECT_URL, change-password sync/revocation, paused 402 vs billing access, register plan propagation.");

    // 6. /api/health, /api/health/ready e CORS com múltiplas origens em FRONTEND_URL
    const prevFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = " https://app.cliente1.com/ , https://painel.cliente2.com ";
    try {
      const h1 = await req("GET", "/api/health");
      assert.equal(h1.status, 200);
      assert.equal(h1.body.status, "ok");

      const h2 = await req("GET", "/api/health/ready");
      assert.equal(h2.status, 200);
      assert.equal(h2.body.ready, true);

      const corsOk = await fetch(base + "/api/health", { headers: { Origin: "https://painel.cliente2.com" } });
      assert.equal(corsOk.headers.get("access-control-allow-origin"), "https://painel.cliente2.com");

      const corsNoCompetitor = await fetch(base + "/api/health", { headers: { Origin: "https://zapai.com.br" } });
      assert.equal(corsNoCompetitor.headers.get("access-control-allow-origin"), null);
    } finally {
      if (prevFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = prevFrontendUrl;
    }

    // 7. GET /api/auth/config: googleAuthEnabled, cache de 5 min e fallback false seguro
    const regMod = require("../src/routes/registration");
    regMod._clearAuthConfigCache();
    const cfgDefault = await req("GET", "/api/auth/config");
    assert.equal(cfgDefault.status, 200);
    assert.equal(cfgDefault.body.googleAuthEnabled, false);
    assert.equal(cfgDefault.body.googleEnabled, false);

    let settingsFetchCalls = 0;
    let shouldFailSettings = false;
    const origFetch = globalThis.fetch;
    process.env.TEST_AUTH_SETTINGS_FETCH = "true";
    globalThis.fetch = async (url, opts) => {
      if (String(url).endsWith("/auth/v1/settings")) {
        settingsFetchCalls++;
        if (shouldFailSettings) throw new Error("timeout");
        return {
          ok: true,
          json: async () => ({ external: { google: true } }),
        };
      }
      return origFetch(url, opts);
    };
    try {
      regMod._clearAuthConfigCache();
      const cfgTrue = await req("GET", "/api/auth/config");
      assert.equal(cfgTrue.status, 200);
      assert.equal(cfgTrue.body.googleAuthEnabled, true);
      assert.equal(cfgTrue.body.googleEnabled, true);
      assert.equal(settingsFetchCalls, 1);

      // Segunda chamada dentro de 5 min usa cache sem refazer fetch
      const cfgCached = await req("GET", "/api/auth/config");
      assert.equal(cfgCached.status, 200);
      assert.equal(cfgCached.body.googleAuthEnabled, true);
      assert.equal(settingsFetchCalls, 1);

      // Em erro/timeout após expirar cache, cai para fallback seguro googleAuthEnabled=false (HTTP 200)
      regMod._clearAuthConfigCache();
      shouldFailSettings = true;
      const cfgErr = await req("GET", "/api/auth/config");
      assert.equal(cfgErr.status, 200);
      assert.equal(cfgErr.body.googleAuthEnabled, false);
    } finally {
      globalThis.fetch = origFetch;
      delete process.env.TEST_AUTH_SETTINGS_FETCH;
      regMod._clearAuthConfigCache();
    }

    console.log("Phase 1 config/health/CORS checks passed ✅");
  } finally {
    regHelper.authClient = origAuthClient;
    await db.from("users").update(origUser).eq("id", 1);
    db.reset();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
