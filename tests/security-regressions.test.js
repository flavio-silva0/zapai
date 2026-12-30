"use strict";
Object.assign(process.env, {
  NODE_ENV: 'test', TEST_MODE: 'true', USE_REAL_GEMINI: 'false', JWT_SECRET: 'isolated-regression-test-secret',
  SUPABASE_URL: 'http://localhost/mock', SUPABASE_SERVICE_KEY: 'mock', GEMINI_API_KEY: 'mock',
  META_APP_SECRET: '', DEBOUNCE_MS: '10', DELAY_MINIMO_MS: '0', DELAY_MAXIMO_MS: '0',
  DELAY_ENTRE_MENSAGENS_MIN_MS: '0', DELAY_ENTRE_MENSAGENS_MAX_MS: '0',
});
const assert = require('node:assert/strict');
const axios = require('axios');
const db = require('../src/mocks/supabaseMock');
const { criarToken, credentialVersion, validateSession } = require('../src/middleware/authMiddleware');
const { quotaModel } = require('../src/utils/aiQuota');
const { extractAiTextFromProviderResponse, isRetryableAIError } = require('../src/utils/aiMessageSafety');
const { app, enviarMensagemMeta } = require('../src/index');

(async () => {
  const { data: user } = await db.from('users').select('*').eq('id', 1).single();
  const original = { ...user };
  const token = criarToken({ userId: 1, tenantId: 1, role: 'owner', credentialVersion: credentialVersion(user.password_hash) });
  assert.equal((await validateSession(token)).tenantId, 1);
  await db.from('users').update({ role: 'viewer' }).eq('id', 1);
  assert.equal((await validateSession(token)).role, 'viewer');
  await db.from('users').update({ is_active: false }).eq('id', 1);
  await assert.rejects(validateSession(token));
  await db.from('users').update({ ...original, password_hash: 'changed' }).eq('id', 1);
  await assert.rejects(validateSession(token));
  await db.from('users').update({ ...original, tenant_id: null }).eq('id', 1);
  await assert.rejects(validateSession(token));
  await db.from('users').update(original).eq('id', 1);

  let calls = 0;
  let modelOptions;
  let turnOptions;
  let generationInput;
  const provider = { getGenerativeModel(options) {
    modelOptions = options;
    return {
      generateContent: async input => { generationInput = input; return ++calls; },
      embedContent: async () => ++calls,
      startChat: options => {
        turnOptions = options;
        return { sendMessage: async () => ++calls };
      },
    };
  } };
  const rpc = db.rpc;
  try {
    db.rpc = async () => ({ data: false });
    const model = quotaModel(provider, 1, {});
    await assert.rejects(model.generateContent('x'), { statusCode: 429 });
    await assert.rejects(model.embedContent('x'), { statusCode: 429 });
    await assert.rejects(model.startChat().sendMessage('x'), { statusCode: 429 });
    assert.equal(calls, 0);
    db.rpc = async () => ({ error: { message: 'database unavailable' } });
    await assert.rejects(model.generateContent('x'), { statusCode: 503 });
    assert.equal(calls, 0);
    let reservations = 0;
    db.rpc = async () => { reservations++; return { data: true }; };
    await model.generateContent('x');
    assert.equal(calls, 1);
    const capped = quotaModel(provider, 1, { generationConfig: { maxOutputTokens: 3000 } });
    assert.equal(modelOptions.generationConfig.maxOutputTokens, 2048);
    await capped.generateContent({ contents: [], generationConfig: { maxOutputTokens: 4500, temperature: 0.25 } });
    assert.deepEqual(generationInput.generationConfig, { maxOutputTokens: 2048, temperature: 0.25 });
    await capped.startChat({ generationConfig: { maxOutputTokens: 4500 } }).sendMessage('x');
    assert.equal(turnOptions.generationConfig.maxOutputTokens, 2048);
    await capped.startChat({ generationConfig: { maxOutputTokens: 220 } }).sendMessage('x');
    assert.equal(turnOptions.generationConfig.maxOutputTokens, 220);
    const prefix = 'x'.repeat(8 * 1024 * 1024);
    const large = quotaModel(provider, 1, { systemInstruction: prefix });
    const chat = large.startChat({ history: [{ role: 'user', parts: [{ text: prefix }] }] });
    await assert.rejects(chat.sendMessage('x'), { statusCode: 413 });
    assert.equal(calls, 4);
    assert.equal(reservations, 4, 'oversized chat must be rejected before reserving quota');
    const rejected = quotaModel({
      getGenerativeModel: () => ({
        generateContent: async () => { throw Object.assign(new Error('quota feedback with synthetic secret'), { status: 429 }); },
      }),
    }, 1, {});
    await assert.rejects(rejected.generateContent('x'), error => {
      assert.equal(error.statusCode, 429);
      assert.equal(isRetryableAIError(error), true);
      assert.equal(error.message, 'Falha na solicitação ao Gemini.');
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.throws(() => extractAiTextFromProviderResponse({
      response: { text: () => { throw new Error('block feedback with synthetic secret'); } },
    }), error => {
      assert.equal(isRetryableAIError(error), false);
      assert.equal(error.message, 'Falha na solicitação ao Gemini.');
      return true;
    });
  } finally { db.rpc = rpc; }

  const originalPost = axios.post;
  try {
    process.env.TEST_MODE = 'false';
    axios.post = async () => {
      throw Object.assign(new Error('upstream request contained synthetic token'), {
        response: { status: 401, data: { error: { code: 190, message: 'upstream echoed the synthetic token' } } },
      });
    };
    await assert.rejects(enviarMensagemMeta('5511955555555', 'Teste', {
      phone_number_id: 'TEST_PHONE_ID', wa_access_token: 'synthetic-token',
    }), { code: 'META_AUTH_ERROR', message: 'Token Meta inválido ou expirado.' });
    const tenantForSend = { phone_number_id: 'TEST_PHONE_ID', wa_access_token: 'synthetic-token' };
    const outboxId = '00000000-0000-0000-0000-000000000042';
    let sends = 0;
    axios.post = async (_url, payload) => {
      sends++;
      assert.equal(payload.biz_opaque_callback_data, `zapai:${outboxId}`);
      throw Object.assign(new Error('ambiguous timeout'), { code: 'ECONNABORTED' });
    };
    await assert.rejects(enviarMensagemMeta('5511955555555', 'Teste', tenantForSend, { outboxId }),
      { code: 'META_ACCEPTANCE_UNKNOWN' });
    assert.equal(sends, 1);
    axios.post = async () => {
      sends++;
      throw Object.assign(new Error('explicit rate limit'), { response: { status: 429, headers: { 'retry-after': '12' } } });
    };
    await assert.rejects(enviarMensagemMeta('5511955555555', 'Teste', tenantForSend, { outboxId }),
      { code: 'META_RATE_LIMIT', retrySeconds: 12 });
    assert.equal(sends, 2, 'retry is left to the durable worker');
  } finally {
    axios.post = originalPost;
    process.env.TEST_MODE = 'true';
  }

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(base + path, options);
  try {
    assert.equal((await request('/api/events')).status, 401);
    assert.equal((await request('/api/events?token=' + token)).status, 401);
    assert.equal((await request('/api/admin/seed', { method: 'POST' })).status, 404);
    const evil = await request('/health', { headers: { Origin: 'https://zapai-attacker.vercel.app' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    assert.equal(evil.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: {}, password: 'abc' }) })).status, 400);
    await db.from('users').update({ role: 'viewer' }).eq('id', 1);
    assert.equal((await request('/api/patients', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ telefone: '123' }) })).status, 403);
    await db.from('users').update(original).eq('id', 1);
    // Insights must use the existing tenant schema and distinguish DB failures from absent contacts.
    await db.from('users_whatsapp').insert({ id: 23, tenant_id: 1, nome: 'Insights test', ai_memory: { interesse: 'Consulta' } });
    const originalFrom = db.from;
    const insightsOptions = { method: 'POST', headers: { Authorization: `Bearer ${token}` } };
    try {
      db.from = function (table) {
        const query = originalFrom.call(this, table);
        if (table === 'users_whatsapp') {
          const select = query.select;
          query.select = function (columns) {
            assert.equal(columns.includes('segmento'), false, 'tenants has nicho, not segmento');
            return select.call(this, columns);
          };
        }
        return query;
      };
      const insights = await request('/api/patients/23/ai-insights', insightsOptions);
      assert.equal(insights.status, 200);
      const analysis = await insights.json();
      assert.ok(analysis.summary);
      assert.equal(analysis.key_points.length, 3);
      assert.equal(analysis.next_steps.length, 5);
      assert.equal(analysis.schema_version, 2);
      assert.ok(analysis.sentiment_reason);
      assert.ok(analysis.closing_reason);
      assert.equal((await request('/api/patients/999999/ai-insights', insightsOptions)).status, 404);
      await db.from('users_whatsapp').insert({ id: 24, tenant_id: 2, nome: 'Private insights' });
      assert.equal((await request('/api/patients/24/ai-insights', insightsOptions)).status, 404);
      db.from = function (table) {
        const query = originalFrom.call(this, table);
        if (table === 'users_whatsapp') {
          const select = query.select;
          query.select = function (columns) {
            const builder = select.call(this, columns);
            builder.maybeSingle = async () => ({ data: null, error: { code: '42703' } });
            return builder;
          };
        }
        return query;
      };
      const unavailable = await request('/api/patients/23/ai-insights', insightsOptions);
      assert.equal(unavailable.status, 500);
      assert.match((await unavailable.json()).error, /consultar o contato/);
    } finally { db.from = originalFrom; }
    process.env.TEST_MODE = 'false';
    assert.equal((await request('/webhook/whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 503);
    process.env.TEST_MODE = 'true';
    const message = (id, from) => ({ id, from, type: 'text', text: { body: 'Olá' } });
    const batch = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
      metadata: { phone_number_id: 'TEST_PHONE_ID' },
      messages: [message('batch-1', '5511988888888'), message('batch-2', '5511977777777')],
    } }] }] };
    assert.equal((await request('/webhook/whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(batch) })).status, 200);
    await new Promise(resolve => setTimeout(resolve, 100));
    const { data: incoming } = await db.from('messages').select('*').eq('origin', 'user');
    assert.equal(incoming.length, 2, 'Every message in the webhook batch must be recorded');

    // A cannot read B, and a B event must not arrive on A's stream.
    await db.from('users_whatsapp').insert({ id: 999, telefone: '5511966666666', tenant_id: 2, nome: 'B only' });
    const list = await request('/api/patients', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).some(patient => patient.tenant_id === 2), false);
    const abort = new AbortController();
    const response = await request('/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: abort.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await reader.read(); // connected event
    await db.from('users').insert({ id: 2, tenant_id: 2, role: 'owner', is_active: true, password_hash: 'b' });
    await db.from('tenants').insert({ id: 2, status: 'ativo' });
    const tokenB = criarToken({ userId: 2, tenantId: 2, credentialVersion: credentialVersion('b') });
    const createB = await request('/api/patients', { method: 'POST', headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ telefone: '11955555555', nome: 'Private B' }) });
    assert.equal(createB.status, 201);
    const nextEvent = reader.read();
    const event = await Promise.race([nextEvent, new Promise(resolve => setTimeout(() => resolve(null), 80))]);
    assert.equal(event, null, 'A must not receive B events');
    abort.abort();
    await nextEvent.catch(() => {});

    // A joined channel credential must be absent from live events and replay.
    const fakeToken = 'synthetic-meta-token-for-sse-test';
    await db.from('users_whatsapp').insert({
      id: 950, tenant_id: 1, nome: 'Manual', telefone: '5511955555555', is_ai_active: true,
      tenants: { id: 1, phone_number_id: 'TEST_PHONE_ID', wa_access_token: fakeToken },
    });
    await db.from('users').insert({ id: 3, tenant_id: 1, role: 'viewer', is_active: true, password_hash: 'viewer' });
    const viewerToken = criarToken({ userId: 3, tenantId: 1, credentialVersion: credentialVersion('viewer') });
    const readPatientUpdate = async response => {
      const reader = response.body.getReader();
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          assert.equal(done, false, 'SSE ended before patient_updated was received');
          buffer += Buffer.from(value).toString('utf8');
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop();
          for (const block of blocks) {
            if (!block.includes('event: patient_updated\n')) continue;
            const event = JSON.parse(block.split('\ndata: ')[1]);
            if (event.id !== 950) continue;
            assert.equal(event.is_ai_active, false);
            assert.equal(event.telefone, '5511955555555');
            assert.equal('tenants' in event, false);
            assert.equal(block.includes(fakeToken), false);
            return;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    };
    const viewerHeaders = { Authorization: `Bearer ${viewerToken}` };
    const live = await request('/api/events', { headers: viewerHeaders, signal: AbortSignal.timeout(3000) });
    assert.equal(live.status, 200);
    const sent = await request('/api/patients/950/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ texto: 'Mensagem manual de teste' }),
    });
    assert.equal(sent.status, 200);
    await readPatientUpdate(live);
    const replay = await request('/api/events', {
      headers: { ...viewerHeaders, 'Last-Event-ID': '0' },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(replay.status, 200);
    await readPatientUpdate(replay);
    for (let i = 0; i < 15; i++) await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal((await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 429);
    console.log('Security regressions passed: session revocation, tenant, RBAC, HMAC, CORS, quota fail-closed, rate limit.');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
