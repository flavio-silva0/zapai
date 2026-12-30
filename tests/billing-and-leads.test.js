"use strict";

process.env.TEST_MODE = "true";
process.env.USE_REAL_GEMINI = "false";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "isolated-test-secret-not-for-production";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { criarToken, credentialVersion } = require("../src/middleware/authMiddleware");
const getDatabase = require("../src/utils/database");
const { app } = require("../src/index");
const { getActiveBillingProvider } = require("../src/routes/billing");

function signStripePayload(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

async function invoke(method, url, { token, body, rawBody, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", async () => {
      try {
        const { port } = server.address();
        const reqHeaders = { ...headers };
        if (token) reqHeaders.Authorization = `Bearer ${token}`;
        const payloadString = rawBody !== undefined
          ? rawBody
          : body !== undefined
            ? JSON.stringify(body)
            : undefined;
        if (payloadString !== undefined && !reqHeaders["Content-Type"]) {
          reqHeaders["Content-Type"] = "application/json";
        }

        const response = await fetch(`http://127.0.0.1:${port}${url}`, {
          method,
          headers: reqHeaders,
          body: payloadString,
        });
        const text = await response.text();
        let parsed = text;
        try {
          parsed = JSON.parse(text);
        } catch (_) {}
        resolve({ status: response.status, body: parsed });
      } catch (err) {
        reject(err);
      } finally {
        server.closeAllConnections?.();
        server.close();
      }
    });
    server.on("error", reject);
  });
}

(async () => {
  const db = getDatabase();
  if (typeof db.reset === "function") db.reset();
  else if (typeof db._reset === "function") db._reset();

  const tenantId = "tenant-billing-test-01";
  const userId = "user-billing-test-01";
  const passwordHash = "$2a$12$abcdefghijklmnopqrstuv";

  await db.from("tenants").insert({
    id: tenantId,
    nome: "Clínica Sorriso Perfeito",
    nicho: "dental",
    plan: "starter",
    max_leads: 2, // Limit set to 2 for fast test verification
    status: "trial",
    bot_name: "ZapAI",
    bot_emoji: "🦷",
    trial_ends_at: new Date(Date.now() + 7 * 86400000).toISOString(),
  });

  await db.from("users").insert({
    id: userId,
    tenant_id: tenantId,
    email: "owner@sorriso.com.br",
    password_hash: passwordHash,
    nome: "Dr. Flávio",
    role: "owner",
    is_active: true,
  });

  const ownerToken = criarToken({
    userId,
    tenantId,
    role: "owner",
    email: "owner@sorriso.com.br",
    credentialVersion: credentialVersion(passwordHash),
  });

  // 1. Verify GET /api/billing/plans returns 4 plans with aligned quotas & supportedPaymentMethods
  const plansRes = await invoke("GET", "/api/billing/plans");
  assert.equal(plansRes.status, 200);
  assert.equal(Array.isArray(plansRes.body.plans), true);
  assert.equal(plansRes.body.plans.length, 4);
  assert.deepEqual(plansRes.body.supportedPaymentMethods, ["PIX", "CREDIT_CARD"]);
  assert.deepEqual(
    plansRes.body.plans.map((p) => [p.id, p.maxLeads, p.priceMonthly, p.dailyAiQuota]),
    [
      ["starter", 150, 69.9, 600],
      ["growth", 300, 119.9, 1500],
      ["pro", 500, 169.9, 3000],
      ["enterprise", null, 249.9, 6000],
    ]
  );

  // 2. Verify Lead Limit Enforcement on POST /api/patients
  const lead1 = await invoke("POST", "/api/patients", {
    token: ownerToken,
    body: { nome: "Lead 1", telefone: "5511988880001" },
  });
  assert.equal(lead1.status, 201);

  const lead2 = await invoke("POST", "/api/patients", {
    token: ownerToken,
    body: { nome: "Lead 2", telefone: "5511988880002" },
  });
  assert.equal(lead2.status, 201);

  // 3rd lead must be blocked with HTTP 402 LEAD_LIMIT_REACHED
  const lead3Blocked = await invoke("POST", "/api/patients", {
    token: ownerToken,
    body: { nome: "Lead 3", telefone: "5511988880003" },
  });
  assert.equal(lead3Blocked.status, 402);
  assert.equal(lead3Blocked.body.code, "LEAD_LIMIT_REACHED");

  // 3. Verify GET /api/billing/subscription shows limitReached = true & trial quota 150
  const subBefore = await invoke("GET", "/api/billing/subscription", { token: ownerToken });
  assert.equal(subBefore.status, 200);
  assert.equal(subBefore.body.usage.currentLeads, 2);
  assert.equal(subBefore.body.usage.maxLeads, 2);
  assert.equal(subBefore.body.usage.limitReached, true);
  assert.equal(subBefore.body.usage.dailyAiQuota, 150);
  assert.deepEqual(subBefore.body.supportedPaymentMethods, ["PIX", "CREDIT_CARD"]);

  // 4. Verify Enterprise quote uses official support number (not 5511999999999)
  const enterpriseRes = await invoke("POST", "/api/billing/checkout", {
    token: ownerToken,
    body: { planId: "enterprise" },
  });
  assert.equal(enterpriseRes.status, 200);
  assert.equal(enterpriseRes.body.customQuoteRequired, true);
  assert.ok(enterpriseRes.body.contactUrl.includes("5511962566086"));
  assert.equal(enterpriseRes.body.contactUrl.includes("5511999999999"), false);

  // 5. Verify BILLING_PROVIDER=asaas precedence & cpfCnpj validation
  const prevProvider = process.env.BILLING_PROVIDER;
  const prevStripeKey = process.env.STRIPE_SECRET_KEY;
  const prevAsaasKey = process.env.ASAAS_API_KEY;
  try {
    process.env.BILLING_PROVIDER = "asaas";
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.ASAAS_API_KEY = "asaas_test_dummy";
    assert.equal(getActiveBillingProvider(), "asaas");

    const invalidCpfCheckout = await invoke("POST", "/api/billing/checkout", {
      token: ownerToken,
      body: { planId: "growth", paymentMethod: "PIX", cpfCnpj: "123" },
    });
    assert.equal(invalidCpfCheckout.status, 400);
  } finally {
    if (prevProvider === undefined) delete process.env.BILLING_PROVIDER;
    else process.env.BILLING_PROVIDER = prevProvider;
    if (prevStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = prevStripeKey;
    if (prevAsaasKey === undefined) delete process.env.ASAAS_API_KEY;
    else process.env.ASAAS_API_KEY = prevAsaasKey;
  }

  // 6. Upgrade to Growth plan (300 leads) via Checkout + Sandbox Confirmation
  const checkoutRes = await invoke("POST", "/api/billing/checkout", {
    token: ownerToken,
    body: {
      planId: "growth",
      billingCycle: "monthly",
      paymentMethod: "PIX",
    },
  });
  assert.equal(checkoutRes.status, 201);
  assert.equal(checkoutRes.body.plan.id, "growth");
  assert.ok(checkoutRes.body.invoiceId);

  const confirmRes = await invoke("POST", "/api/billing/confirm-sandbox", {
    token: ownerToken,
    body: { invoiceId: checkoutRes.body.invoiceId },
  });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.plan.id, "growth");
  assert.equal(confirmRes.body.usage.maxLeads, 300);
  assert.equal(confirmRes.body.usage.limitReached, false);
  assert.equal(confirmRes.body.usage.dailyAiQuota, 1500);

  // 7. Creating the 3rd lead now succeeds after plan upgrade!
  const lead3AfterUpgrade = await invoke("POST", "/api/patients", {
    token: ownerToken,
    body: { nome: "Lead 3", telefone: "5511988880003" },
  });
  assert.equal(lead3AfterUpgrade.status, 201);

  // 8. Verify Self-Service WhatsApp Cloud API Configuration
  const saveWaRes = await invoke("PUT", "/api/tenant/whatsapp", {
    token: ownerToken,
    body: {
      clinic_phone: "5511999997777",
      phone_number_id: "1092837465",
      wa_access_token: "EAAG_TEST_PERMANENT_META_TOKEN_123456",
    },
  });
  assert.equal(saveWaRes.status, 200);
  assert.equal(saveWaRes.body.success, true);

  const getWaRes = await invoke("GET", "/api/tenant/whatsapp", { token: ownerToken });
  assert.equal(getWaRes.status, 200);
  assert.equal(getWaRes.body.phone_number_id, "1092837465");
  assert.equal(getWaRes.body.clinic_phone, "5511999997777");
  assert.equal(getWaRes.body.has_token, true);

  // 9. Verify Stripe Webhook Security: missing secret outside TEST_MODE -> 503
  try {
    process.env.TEST_MODE = "false";
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const noSecretStripe = await invoke("POST", "/api/billing/webhooks/stripe", {
      body: { id: "evt_no_secret", type: "checkout.session.completed", data: { object: {} } },
    });
    assert.equal(noSecretStripe.status, 503);
  } finally {
    process.env.TEST_MODE = "true";
  }

  // 10. Verify Stripe HMAC signature validation, unpaid guard, idempotency, invoice.payment_failed & cancel
  const stripeSecret = "whsec_test_billing_secret_123";
  process.env.STRIPE_WEBHOOK_SECRET = stripeSecret;
  try {
    const unpaidPayload = JSON.stringify({
      id: "evt_stripe_unpaid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_unpaid_1",
          payment_status: "unpaid",
          customer: "cus_mock_stripe_tenant",
          subscription: "sub_mock_unpaid",
          client_reference_id: tenantId,
          metadata: { tenant_id: tenantId, plan_id: "pro", billing_cycle: "annual" },
        },
      },
    });

    // Missing header -> 401
    const missingSigRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: unpaidPayload,
    });
    assert.equal(missingSigRes.status, 401);

    // Invalid signature -> 403
    const badSigRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: unpaidPayload,
      headers: { "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` },
    });
    assert.equal(badSigRes.status, 403);

    // Expired timestamp (>300s) -> 403
    const expiredTs = Math.floor(Date.now() / 1000) - 360;
    const expiredRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: unpaidPayload,
      headers: { "stripe-signature": signStripePayload(unpaidPayload, stripeSecret, expiredTs) },
    });
    assert.equal(expiredRes.status, 403);

    // Valid signature + unpaid session -> 200, but does NOT upgrade plan from growth to pro
    const validUnpaidRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: unpaidPayload,
      headers: { "stripe-signature": signStripePayload(unpaidPayload, stripeSecret) },
    });
    assert.equal(validUnpaidRes.status, 200);
    const subStillGrowth = await invoke("GET", "/api/billing/subscription", { token: ownerToken });
    assert.equal(subStillGrowth.body.plan.id, "growth");

    // Valid signature (including multiple v1= during secret rotation) + paid checkout.session.completed -> Pro (500 leads)
    const paidPayload = JSON.stringify({
      id: "evt_stripe_paid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_mock_stripe_session_999",
          payment_status: "paid",
          customer: "cus_mock_stripe_tenant",
          subscription: "sub_mock_stripe_subscription_999",
          invoice: "in_mock_first_1",
          amount_total: 173880,
          client_reference_id: tenantId,
          metadata: {
            tenant_id: tenantId,
            plan_id: "pro",
            billing_cycle: "annual",
          },
        },
      },
    });
    const nowTs = Math.floor(Date.now() / 1000);
    const validSig = crypto
      .createHmac("sha256", stripeSecret)
      .update(`${nowTs}.${paidPayload}`, "utf8")
      .digest("hex");

    const stripeWebhookRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: paidPayload,
      headers: { "stripe-signature": `t=${nowTs},v1=${"a".repeat(64)},v1=${validSig}` },
    });
    assert.equal(stripeWebhookRes.status, 200);
    assert.equal(stripeWebhookRes.body.received, true);
    assert.equal(stripeWebhookRes.body.duplicate, undefined);

    // Duplicate evt_stripe_paid_1 -> 200 { received: true, duplicate: true }
    const duplicateStripeRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: paidPayload,
      headers: { "stripe-signature": signStripePayload(paidPayload, stripeSecret) },
    });
    assert.equal(duplicateStripeRes.status, 200);
    assert.equal(duplicateStripeRes.body.received, true);
    assert.equal(duplicateStripeRes.body.duplicate, true);

    const subAfterStripe = await invoke("GET", "/api/billing/subscription", { token: ownerToken });
    assert.equal(subAfterStripe.status, 200);
    assert.equal(subAfterStripe.body.plan.id, "pro");
    assert.equal(subAfterStripe.body.plan.maxLeads, 500);
    assert.equal(subAfterStripe.body.usage.maxLeads, 500);
    assert.equal(subAfterStripe.body.tenant.billing_customer_id, "cus_mock_stripe_tenant");
    assert.equal(subAfterStripe.body.tenant.billing_subscription_id, "sub_mock_stripe_subscription_999");
    assert.equal(subAfterStripe.body.tenant.billing_provider, "stripe");

    // invoice.payment_failed resolved via billing_subscription_id (without metadata on invoice object)
    const failPayload = JSON.stringify({
      id: "evt_stripe_fail_1",
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_mock_failed_1",
          subscription: "sub_mock_stripe_subscription_999",
          customer: "cus_mock_stripe_tenant",
          amount_due: 16990,
          hosted_invoice_url: "https://invoice.stripe.com/i/test_failed",
        },
      },
    });
    const failRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: failPayload,
      headers: { "stripe-signature": signStripePayload(failPayload, stripeSecret) },
    });
    assert.equal(failRes.status, 200);
    const { data: tenantPastDue } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantPastDue.subscription_status, "past_due");
    const { data: failedInv } = await db.from("billing_invoices").select("*").eq("external_id", "in_mock_failed_1").maybeSingle();
    assert.equal(failedInv?.status, "failed");

    // Verify 23514 check-constraint fallback ("failed" -> "overdue") when legacy DB lacks 'failed' in billing_invoices_status_check
    const origFrom = db.from;
    db.from = (table) => {
      const builder = origFrom(table);
      if (table !== "billing_invoices") return builder;
      const origInsert = builder.insert.bind(builder);
      return {
        ...builder,
        insert(row) {
          if (row && row.status === "failed") {
            return Promise.resolve({
              data: null,
              error: { code: "23514", message: 'new row for relation "billing_invoices" violates check constraint "billing_invoices_status_check"' },
            });
          }
          return origInsert(row);
        },
      };
    };
    try {
      const failFallbackPayload = JSON.stringify({
        id: "evt_stripe_fail_23514",
        type: "invoice.payment_failed",
        data: {
          object: {
            id: "in_mock_failed_23514",
            subscription: "sub_mock_stripe_subscription_999",
            customer: "cus_mock_stripe_tenant",
            amount_due: 16990,
          },
        },
      });
      const failFallbackRes = await invoke("POST", "/api/billing/webhooks/stripe", {
        rawBody: failFallbackPayload,
        headers: { "stripe-signature": signStripePayload(failFallbackPayload, stripeSecret) },
      });
      assert.equal(failFallbackRes.status, 200);
    } finally {
      db.from = origFrom;
    }
    const { data: fallbackInv } = await db.from("billing_invoices").select("*").eq("external_id", "in_mock_failed_23514").maybeSingle();
    assert.equal(fallbackInv?.status, "overdue");
    assert.equal(fallbackInv?.metadata?.raw_status, "failed");

    // POST /api/billing/cancel sets canceled_at_period_end
    const cancelRes = await invoke("POST", "/api/billing/cancel", { token: ownerToken });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.success, true);
    const { data: tenantCanceledPeriod } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantCanceledPeriod.subscription_status, "canceled_at_period_end");

    // Stripe Webhook (customer.subscription.deleted -> canceled status & tenant paused)
    const subDeletedPayload = JSON.stringify({
      id: "evt_stripe_sub_deleted_1",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_mock_stripe_subscription_999",
          customer: "cus_mock_stripe_tenant",
        },
      },
    });
    const stripeCancelWebhookRes = await invoke("POST", "/api/billing/webhooks/stripe", {
      rawBody: subDeletedPayload,
      headers: { "stripe-signature": signStripePayload(subDeletedPayload, stripeSecret) },
    });
    assert.equal(stripeCancelWebhookRes.status, 200);
    assert.equal(stripeCancelWebhookRes.body.received, true);

    const { data: tenantInDb } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantInDb.subscription_status, "canceled");
    assert.equal(tenantInDb.status, "pausado");

    // Shared contract (#19): paused tenant keeps /api/billing/* accessible (200) while operational routes return 402 SUBSCRIPTION_PAUSED
    const subWhilePaused = await invoke("GET", "/api/billing/subscription", { token: ownerToken });
    assert.equal(subWhilePaused.status, 200);
    const patientsWhilePaused = await invoke("GET", "/api/patients", { token: ownerToken });
    assert.equal(patientsWhilePaused.status, 402);
    assert.equal(patientsWhilePaused.body.code, "SUBSCRIPTION_PAUSED");
  } finally {
    delete process.env.STRIPE_WEBHOOK_SECRET;
  }

  // 11. Verify Asaas Webhook Security (503 without token in prod, 401 bad token, idempotency, overdue & deleted)
  try {
    process.env.TEST_MODE = "false";
    delete process.env.ASAAS_WEBHOOK_TOKEN;
    const noTokenAsaas = await invoke("POST", "/api/billing/webhooks/asaas", {
      body: { id: "evt_asaas_no_tok", event: "PAYMENT_CONFIRMED", payment: { id: "pay_1" } },
    });
    assert.equal(noTokenAsaas.status, 503);
  } finally {
    process.env.TEST_MODE = "true";
  }

  process.env.ASAAS_WEBHOOK_TOKEN = "asaas_webhook_secret_test";
  try {
    const badAsaasAuth = await invoke("POST", "/api/billing/webhooks/asaas", {
      headers: { "asaas-access-token": "wrong_token" },
      body: { id: "evt_asaas_bad", event: "PAYMENT_CONFIRMED", payment: { id: "pay_1" } },
    });
    assert.equal(badAsaasAuth.status, 401);

    const asaasConfirmedBody = {
      id: "evt_asaas_confirmed_1",
      event: "PAYMENT_CONFIRMED",
      payment: {
        id: "pay_asaas_1",
        customer: "cus_asaas_1",
        subscription: "sub_asaas_1",
        externalReference: JSON.stringify({ tenantId, planId: "growth", billingCycle: "monthly" }),
      },
    };
    const asaasOk = await invoke("POST", "/api/billing/webhooks/asaas", {
      headers: { "asaas-access-token": "asaas_webhook_secret_test" },
      body: asaasConfirmedBody,
    });
    assert.equal(asaasOk.status, 200);
    assert.equal(asaasOk.body.received, true);

    const asaasDup = await invoke("POST", "/api/billing/webhooks/asaas", {
      headers: { "asaas-access-token": "asaas_webhook_secret_test" },
      body: asaasConfirmedBody,
    });
    assert.equal(asaasDup.status, 200);
    assert.equal(asaasDup.body.duplicate, true);

    const { data: tenantAsaasActive } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantAsaasActive.status, "ativo");
    assert.equal(tenantAsaasActive.billing_provider, "asaas");

    const asaasOverdue = await invoke("POST", "/api/billing/webhooks/asaas", {
      headers: { "asaas-access-token": "asaas_webhook_secret_test" },
      body: {
        id: "evt_asaas_overdue_1",
        event: "PAYMENT_OVERDUE",
        payment: { id: "pay_asaas_2", subscription: "sub_asaas_1", customer: "cus_asaas_1" },
      },
    });
    assert.equal(asaasOverdue.status, 200);
    const { data: tenantAsaasPastDue } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantAsaasPastDue.subscription_status, "past_due");

    const asaasSubDel = await invoke("POST", "/api/billing/webhooks/asaas", {
      headers: { "asaas-access-token": "asaas_webhook_secret_test" },
      body: {
        id: "evt_asaas_sub_del_1",
        event: "SUBSCRIPTION_DELETED",
        subscription: { id: "sub_asaas_1", customer: "cus_asaas_1" },
      },
    });
    assert.equal(asaasSubDel.status, 200);
    const { data: tenantAsaasPaused } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantAsaasPaused.subscription_status, "canceled");
    assert.equal(tenantAsaasPaused.status, "pausado");
  } finally {
    delete process.env.ASAAS_WEBHOOK_TOKEN;
  }

  // 12. Production Guard: NODE_ENV=production without Stripe/Asaas must NOT expose sandbox free activation
  const supabasePkg = require("@supabase/supabase-js");
  const origCreateClient = supabasePkg.createClient;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevTestMode = process.env.TEST_MODE;
  const prevStripe = process.env.STRIPE_SECRET_KEY;
  const prevAsaas = process.env.ASAAS_API_KEY;
  const prevBillProv = process.env.BILLING_PROVIDER;
  try {
    supabasePkg.createClient = () => db;
    process.env.NODE_ENV = "production";
    process.env.TEST_MODE = "false";
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.ASAAS_API_KEY;
    delete process.env.BILLING_PROVIDER;

    const prodPlansRes = await invoke("GET", "/api/billing/plans");
    assert.equal(prodPlansRes.status, 200);
    assert.equal(prodPlansRes.body.provider, "concierge");
    assert.equal(prodPlansRes.body.billingLiveReady, false);

    const prodSubRes = await invoke("GET", "/api/billing/subscription", { token: ownerToken });
    assert.equal(prodSubRes.status, 200);
    assert.equal(prodSubRes.body.provider, "concierge");
    assert.equal(prodSubRes.body.billingLiveReady, false);

    const prodCheckoutRes = await invoke("POST", "/api/billing/checkout", {
      token: ownerToken,
      body: { planId: "pro", billingCycle: "monthly", paymentMethod: "PIX" },
    });
    assert.equal(prodCheckoutRes.status, 200);
    assert.equal(prodCheckoutRes.body.provider, "concierge");
    assert.equal(prodCheckoutRes.body.sandbox, false);
    assert.equal(prodCheckoutRes.body.assistedCheckoutRequired, true);
    assert.ok(prodCheckoutRes.body.contactUrl.includes("5511962566086"));
    assert.equal(
      prodCheckoutRes.body.message,
      "Pagamento automático online em ativação. Finalize sua assinatura com ativação imediata pelo nosso WhatsApp oficial."
    );

    // Direct confirm-sandbox bypass must also be denied (403) in production
    const prodConfirmBypass = await invoke("POST", "/api/billing/confirm-sandbox", {
      token: ownerToken,
      body: { planId: "pro", billingCycle: "monthly" },
    });
    assert.equal(prodConfirmBypass.status, 403);

    // Tenant must remain paused on growth (never promoted to ativo / pro for free)
    const { data: tenantAfterProdGuard } = await db.from("tenants").select("*").eq("id", tenantId).maybeSingle();
    assert.equal(tenantAfterProdGuard.status, "pausado");
    assert.equal(tenantAfterProdGuard.plan, "growth");
  } finally {
    supabasePkg.createClient = origCreateClient;
    process.env.NODE_ENV = prevNodeEnv;
    process.env.TEST_MODE = prevTestMode;
    if (prevStripe === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = prevStripe;
    if (prevAsaas === undefined) delete process.env.ASAAS_API_KEY;
    else process.env.ASAAS_API_KEY = prevAsaas;
    if (prevBillProv === undefined) delete process.env.BILLING_PROVIDER;
    else process.env.BILLING_PROVIDER = prevBillProv;
  }

  console.log("✅ Billing, Lead Limits, Stripe/Asaas Webhooks, Idempotency & Cancel tests passed!");
  process.exit(0);
})();
