"use strict";

const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const database = require("../utils/database");
const { requireAuth, forbidViewer } = require("../middleware/authMiddleware");
const { rateLimit } = require("../middleware/requestProtection");
const {
  PLANS,
  PLAN_ORDER,
  getSupportWhatsAppNumber,
  getPlanConfig,
  buildTenantUsageSummary,
} = require("../utils/plans");

const router = express.Router();
const supabase = database();

const SUPPORTED_PAYMENT_METHODS = Object.freeze({
  stripe: ["CREDIT_CARD"],
  asaas: ["PIX", "BOLETO", "CREDIT_CARD"],
  sandbox: ["PIX", "CREDIT_CARD"],
});

const WEBHOOK_EVENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEMORY_WEBHOOK_EVENTS = 10000;
const processedWebhookEvents = new Map();

function isTestEnvironment() {
  return process.env.TEST_MODE === "true" || process.env.TEST_MODE === "1";
}

function isProductionConciergeFallback(provider) {
  return (
    provider === "sandbox" &&
    process.env.NODE_ENV === "production" &&
    !isTestEnvironment()
  );
}

function buildPublicBillingState() {
  const activeProvider = getActiveBillingProvider();
  const isProdSandbox = isProductionConciergeFallback(activeProvider);
  return {
    activeProvider,
    provider: isProdSandbox ? "concierge" : activeProvider,
    billingLiveReady: activeProvider !== "sandbox",
    isProdSandbox,
    supportedPaymentMethods: getSupportedPaymentMethods(activeProvider),
  };
}

function getActiveBillingProvider() {
  const preferred = String(process.env.BILLING_PROVIDER || "").trim().toLowerCase();
  const isTest = isTestEnvironment();

  if (preferred === "asaas" && process.env.ASAAS_API_KEY) return "asaas";
  if (preferred === "stripe" && process.env.STRIPE_SECRET_KEY) return "stripe";
  if (preferred === "sandbox" && (isTest || process.env.BILLING_SANDBOX_MODE === "true")) {
    return "sandbox";
  }

  if ((preferred === "stripe" || preferred === "asaas") && isTest) return "sandbox";

  if (process.env.STRIPE_SECRET_KEY) return "stripe";
  if (process.env.ASAAS_API_KEY) return "asaas";
  return "sandbox";
}

function getSupportedPaymentMethods(provider) {
  return SUPPORTED_PAYMENT_METHODS[provider] || SUPPORTED_PAYMENT_METHODS.sandbox;
}

function getAsaasBaseUrl() {
  const env = String(process.env.ASAAS_ENVIRONMENT || "production").toLowerCase();
  return env === "sandbox"
    ? "https://sandbox.asaas.com/api/v3"
    : "https://api.asaas.com/v3";
}

function isValidCpfCnpj(digits) {
  return /^(\d{11}|\d{14})$/.test(String(digits || ""));
}

function computeNextPeriodEnd(billingCycle = "monthly") {
  const next = new Date();
  if (billingCycle === "annual") {
    next.setFullYear(next.getFullYear() + 1);
  } else {
    next.setMonth(next.getMonth() + 1);
  }
  return next.toISOString();
}

function pruneProcessedWebhookEvents(now = Date.now()) {
  for (const [key, timestamp] of processedWebhookEvents.entries()) {
    if (now - timestamp > WEBHOOK_EVENT_TTL_MS) {
      processedWebhookEvents.delete(key);
    }
  }
  if (processedWebhookEvents.size > MAX_MEMORY_WEBHOOK_EVENTS) {
    let removed = 0;
    for (const key of processedWebhookEvents.keys()) {
      processedWebhookEvents.delete(key);
      if (++removed >= 1000) break;
    }
  }
}

function isMissingWebhookEventsTableError(error) {
  const msg = String(error?.message || "").toLowerCase();
  return (
    error?.code === "42P01" ||
    msg.includes("billing_webhook_events") ||
    msg.includes("does not exist")
  );
}

async function claimBillingWebhookEvent({ provider, eventId, eventType, payload }) {
  if (!eventId) return { duplicate: false };

  const normalizedId = String(eventId).trim();
  const memoryKey = `${provider}:${normalizedId}`;
  const now = Date.now();
  pruneProcessedWebhookEvents(now);

  const cachedAt = processedWebhookEvents.get(memoryKey);
  if (cachedAt && now - cachedAt <= WEBHOOK_EVENT_TTL_MS) {
    return { duplicate: true };
  }

  try {
    const { data: existing, error: selErr } = await supabase
      .from("billing_webhook_events")
      .select("event_id")
      .eq("provider", provider)
      .eq("event_id", normalizedId)
      .maybeSingle();

    if (selErr) throw selErr;
    if (existing) {
      processedWebhookEvents.set(memoryKey, now);
      return { duplicate: true };
    }

    const { error: insErr } = await supabase.from("billing_webhook_events").insert({
      provider,
      event_id: normalizedId,
      event_type: eventType || null,
      payload: payload || null,
    });

    if (insErr) {
      if (insErr.code === "23505") {
        processedWebhookEvents.set(memoryKey, now);
        return { duplicate: true };
      }
      throw insErr;
    }
  } catch (err) {
    if (!isMissingWebhookEventsTableError(err)) {
      console.warn(`[BILLING WEBHOOK] Idempotência DB indisponível (${provider}): ${err.message}`);
    }
  }

  processedWebhookEvents.set(memoryKey, now);
  return { duplicate: false };
}

async function releaseBillingWebhookEvent({ provider, eventId }) {
  if (!eventId) return;
  const normalizedId = String(eventId).trim();
  processedWebhookEvents.delete(`${provider}:${normalizedId}`);
  try {
    await supabase
      .from("billing_webhook_events")
      .delete()
      .eq("provider", provider)
      .eq("event_id", normalizedId);
  } catch (_) {}
}

function isRemoteNotFoundError(err) {
  const status = err?.response?.status;
  const msg = String(err?.response?.data?.error?.message || err?.message || "").toLowerCase();
  return status === 404 || msg.includes("no such subscription") || msg.includes("already canceled");
}

async function cancelRemoteSubscription({ provider, subscriptionId, atPeriodEnd = false }) {
  if (!subscriptionId) return { skipped: true };

  if (provider === "stripe" && String(subscriptionId).startsWith("sub_")) {
    if (!process.env.STRIPE_SECRET_KEY) {
      if (isTestEnvironment()) return { skipped: true };
      throw Object.assign(new Error("Chave STRIPE_SECRET_KEY não configurada no servidor."), { statusCode: 503 });
    }
    if (isTestEnvironment()) return { skipped: true };

    try {
      if (atPeriodEnd) {
        const body = new URLSearchParams();
        body.append("cancel_at_period_end", "true");
        await axios.post(
          `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
          body.toString(),
          {
            headers: {
              Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout: 12000,
          }
        );
      } else {
        await axios.delete(
          `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
          {
            headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
            timeout: 12000,
          }
        );
      }
    } catch (err) {
      if (!isRemoteNotFoundError(err)) throw err;
    }
    return { canceled: true };
  }

  if (provider === "asaas" && !String(subscriptionId).startsWith("sub_sandbox_")) {
    if (!process.env.ASAAS_API_KEY) {
      if (isTestEnvironment()) return { skipped: true };
      throw Object.assign(new Error("Chave ASAAS_API_KEY não configurada no servidor."), { statusCode: 503 });
    }
    if (isTestEnvironment()) return { skipped: true };

    try {
      await axios.delete(
        `${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(subscriptionId)}`,
        {
          headers: { access_token: process.env.ASAAS_API_KEY },
          timeout: 12000,
        }
      );
    } catch (err) {
      if (!isRemoteNotFoundError(err)) throw err;
    }
    return { canceled: true };
  }

  return { skipped: true };
}

async function getTenantLeadCount(tenantId) {
  if (!tenantId) return 0;
  const { data, count, error } = await supabase
    .from("users_whatsapp")
    .select("id", { count: "exact" })
    .eq("tenant_id", tenantId);
  if (error) return 0;
  if (typeof count === "number") return count;
  return Array.isArray(data) ? data.length : 0;
}

async function activateTenantSubscription({
  tenantId,
  planId,
  billingCycle = "monthly",
  provider = "sandbox",
  customerId = null,
  subscriptionId = null,
  periodEnd = null,
}) {
  const planConfig = getPlanConfig(planId);
  const effectivePeriodEnd = periodEnd || computeNextPeriodEnd(billingCycle);

  // Evita dupla assinatura em upgrade/downgrade ou troca de ciclo/provedor
  try {
    const { data: currentTenant } = await supabase
      .from("tenants")
      .select("id, billing_provider, billing_subscription_id")
      .eq("id", tenantId)
      .maybeSingle();

    const prevSubId = currentTenant?.billing_subscription_id;
    const prevProvider = currentTenant?.billing_provider || provider;
    if (prevSubId && subscriptionId && String(prevSubId) !== String(subscriptionId)) {
      await cancelRemoteSubscription({
        provider: prevProvider,
        subscriptionId: prevSubId,
        atPeriodEnd: false,
      });
    }
  } catch (cancelErr) {
    console.warn(`[BILLING] Aviso ao encerrar assinatura anterior do tenant ${tenantId}: ${cancelErr.message}`);
  }

  const fullUpdate = {
    status: "ativo",
    plan: planConfig.dbSlug,
    max_leads: planConfig.maxLeads,
    billing_provider: provider,
    billing_cycle: billingCycle,
    subscription_status: "active",
    current_period_end: effectivePeriodEnd,
  };
  if (customerId) fullUpdate.billing_customer_id = customerId;
  if (subscriptionId) fullUpdate.billing_subscription_id = subscriptionId;

  let { data, error } = await supabase
    .from("tenants")
    .update(fullUpdate)
    .eq("id", tenantId)
    .select()
    .single();

  // Fallback seguro caso a migration de colunas extras ainda não tenha sido aplicada no banco remoto
  if (error && (error.code === "42703" || String(error.message || "").includes("column"))) {
    const safePlan = ["basic", "pro", "enterprise"].includes(planConfig.dbSlug)
      ? planConfig.dbSlug
      : planConfig.id === "starter"
        ? "basic"
        : "pro";
    const minimalResult = await supabase
      .from("tenants")
      .update({
        status: "ativo",
        plan: safePlan,
      })
      .eq("id", tenantId)
      .select()
      .single();
    data = minimalResult.data;
    error = minimalResult.error;
  }

  if (error) throw error;
  return data;
}

function verifyStripeWebhookSignature(req, webhookSecret) {
  if (!webhookSecret) {
    if (!isTestEnvironment()) {
      return {
        ok: false,
        status: 503,
        error: "Webhook Stripe indisponível: configure STRIPE_WEBHOOK_SECRET.",
      };
    }
    return { ok: true };
  }

  const sigHeader = req.headers["stripe-signature"];
  if (!sigHeader || typeof sigHeader !== "string") {
    return { ok: false, status: 401, error: "Assinatura Stripe ausente." };
  }

  let timestamp = null;
  const signatures = [];
  for (const part of sigHeader.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t" && !timestamp) timestamp = val;
    else if (key === "v1" && val) signatures.push(val);
  }

  const tsSeconds = Number(timestamp);
  if (!timestamp || !/^\d+$/.test(timestamp) || !Number.isFinite(tsSeconds) || signatures.length === 0) {
    return { ok: false, status: 401, error: "Cabeçalho Stripe inválido." };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > 300) {
    return { ok: false, status: 403, error: "Assinatura Stripe expirada." };
  }

  const signedPayload = Buffer.isBuffer(req.rawBody)
    ? Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), req.rawBody])
    : Buffer.from(
        `${timestamp}.${typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body || {})}`,
        "utf8"
      );

  const expectedHex = crypto.createHmac("sha256", webhookSecret).update(signedPayload).digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  const valid = signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
  });

  if (!valid) {
    return { ok: false, status: 403, error: "Assinatura Stripe inválida." };
  }

  return { ok: true };
}

async function lookupTenantByProviderRefs({ provider, subscriptionId, customerId }) {
  if (subscriptionId) {
    const { data } = await supabase
      .from("tenants")
      .select("id, plan, billing_cycle, billing_provider")
      .eq("billing_subscription_id", String(subscriptionId))
      .maybeSingle();
    if (data) return data;
  }
  if (customerId) {
    let query = supabase
      .from("tenants")
      .select("id, plan, billing_cycle, billing_provider")
      .eq("billing_customer_id", String(customerId));
    if (provider) query = query.eq("billing_provider", provider);
    const { data } = await query.maybeSingle();
    if (data) return data;
  }
  return null;
}

async function resolveStripeWebhookContext(type, obj) {
  const metadataSources = [
    obj.metadata,
    obj.subscription_details?.metadata,
    obj.parent?.subscription_details?.metadata,
    obj.lines?.data?.[0]?.metadata,
  ].filter((m) => m && typeof m === "object");

  let tenantId = obj.client_reference_id || null;
  let planId = null;
  let billingCycle = null;

  for (const meta of metadataSources) {
    if (!tenantId && meta.tenant_id) tenantId = meta.tenant_id;
    if (!planId && meta.plan_id) planId = meta.plan_id;
    if (!billingCycle && meta.billing_cycle) billingCycle = meta.billing_cycle;
  }

  const customerId = obj.customer || null;
  const subscriptionId = type.startsWith("customer.subscription.")
    ? obj.id || null
    : obj.subscription || obj.parent?.subscription_details?.subscription || null;

  if (!tenantId || !planId || !billingCycle) {
    const dbTenant = await lookupTenantByProviderRefs({
      provider: "stripe",
      subscriptionId,
      customerId,
    });
    if (dbTenant) {
      if (!tenantId) tenantId = dbTenant.id;
      if (!planId) planId = dbTenant.plan;
      if (!billingCycle) billingCycle = dbTenant.billing_cycle;
    }
  }

  if (!billingCycle) {
    const interval =
      obj.lines?.data?.[0]?.plan?.interval ||
      obj.lines?.data?.[0]?.price?.recurring?.interval ||
      obj.items?.data?.[0]?.price?.recurring?.interval;
    if (interval === "year") billingCycle = "annual";
  }

  const unixPeriodEnd =
    obj.current_period_end ||
    obj.lines?.data?.[0]?.period?.end ||
    null;
  const periodEnd =
    typeof unixPeriodEnd === "number" && unixPeriodEnd > 0
      ? new Date(unixPeriodEnd * 1000).toISOString()
      : null;

  return {
    tenantId: tenantId ? String(tenantId) : null,
    planId: planId || "starter",
    billingCycle: billingCycle === "annual" ? "annual" : "monthly",
    customerId,
    subscriptionId,
    periodEnd,
  };
}

function isInvoiceStatusCheckError(error) {
  const msg = String(error?.message || "").toLowerCase();
  return (
    error?.code === "23514" ||
    msg.includes("billing_invoices_status_check") ||
    msg.includes("check constraint")
  );
}

async function upsertStripeInvoice({
  tenantId,
  externalId,
  planId,
  billingCycle,
  amountBrl,
  status,
  invoiceUrl = null,
  paidAt = null,
  metadata = null,
}) {
  if (!externalId) return;
  try {
    const { data: existing } = await supabase
      .from("billing_invoices")
      .select("id, metadata, invoice_url, paid_at")
      .eq("external_id", externalId)
      .maybeSingle();

    if (existing) {
      const updatePayload = {
        status,
        paid_at: paidAt || existing.paid_at || null,
        invoice_url: invoiceUrl || existing.invoice_url || null,
        metadata: metadata ? { ...(existing.metadata || {}), ...metadata } : existing.metadata,
      };
      const { error: updErr } = await supabase
        .from("billing_invoices")
        .update(updatePayload)
        .eq("id", existing.id);

      if (updErr && status === "failed" && isInvoiceStatusCheckError(updErr)) {
        await supabase
          .from("billing_invoices")
          .update({
            ...updatePayload,
            status: "overdue",
            metadata: { ...(updatePayload.metadata || {}), raw_status: "failed" },
          })
          .eq("id", existing.id);
      }
      return;
    }

    if (!tenantId) return;
    const insertPayload = {
      tenant_id: tenantId,
      provider: "stripe",
      external_id: externalId,
      plan: planId,
      billing_cycle: billingCycle,
      payment_method: "CREDIT_CARD",
      amount_brl: amountBrl,
      status,
      invoice_url: invoiceUrl,
      paid_at: paidAt,
      metadata,
    };
    const { error: insErr } = await supabase.from("billing_invoices").insert(insertPayload);
    if (insErr && status === "failed" && isInvoiceStatusCheckError(insErr)) {
      await supabase
        .from("billing_invoices")
        .insert({
          ...insertPayload,
          status: "overdue",
          metadata: { ...(metadata || {}), raw_status: "failed" },
        });
    }
  } catch (_) {}
}

// ── GET /api/billing/plans (Público) ──────────────────────────
router.get("/plans", (_req, res) => {
  const { provider, billingLiveReady, supportedPaymentMethods } = buildPublicBillingState();
  const plansList = PLAN_ORDER.map((key) => PLANS[key]);
  res.json({
    provider,
    billingLiveReady,
    supportedPaymentMethods,
    currency: "BRL",
    plans: plansList,
  });
});

// ── GET /api/billing/subscription (Autenticado) ───────────────
router.get("/subscription", requireAuth, async (req, res) => {
  const { provider, billingLiveReady, supportedPaymentMethods } = buildPublicBillingState();
  const allPlans = PLAN_ORDER.map((key) => PLANS[key]);
  const tenantId = req.user.tenantId;

  if (!tenantId) {
    return res.json({
      provider,
      billingLiveReady,
      supportedPaymentMethods,
      usage: buildTenantUsageSummary({ plan: "enterprise", status: "ativo" }, 0),
      plans: allPlans,
      availablePlans: allPlans,
      invoices: [],
    });
  }

  const [{ data: tenant, error: tenantErr }, currentLeads] = await Promise.all([
    supabase.from("tenants").select("*").eq("id", tenantId).maybeSingle(),
    getTenantLeadCount(tenantId),
  ]);

  if (tenantErr || !tenant) {
    return res.status(404).json({ error: "Organização não encontrada." });
  }

  let invoices = [];
  try {
    const { data: invData, error: invErr } = await supabase
      .from("billing_invoices")
      .select("*")
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: false })
      .limit(12);
    if (!invErr && Array.isArray(invData)) {
      invoices = invData;
    }
  } catch (_) {
    invoices = [];
  }

  const usage = buildTenantUsageSummary(tenant, currentLeads);
  const activePlan = getPlanConfig(tenant?.plan);

  res.json({
    provider,
    billingLiveReady,
    supportedPaymentMethods,
    tenant,
    plan: activePlan,
    usage,
    plans: allPlans,
    availablePlans: allPlans,
    invoices,
  });
});

// ── POST /api/billing/checkout (Cria assinatura / cobrança) ───
router.post(
  "/checkout",
  requireAuth,
  forbidViewer,
  rateLimit({ limit: 20, windowMs: 15 * 60000 }),
  async (req, res) => {
    const tenantId = req.user.tenantId;
    if (!tenantId) {
      return res.status(400).json({ error: "Apenas contas de clientes podem contratar planos." });
    }

    const {
      planId,
      billingCycle = "monthly",
      paymentMethod = "PIX",
      cpfCnpj,
    } = req.body || {};

    const normalizedCycle = billingCycle === "annual" ? "annual" : "monthly";
    const normalizedMethod = ["PIX", "BOLETO", "CREDIT_CARD"].includes(String(paymentMethod).toUpperCase())
      ? String(paymentMethod).toUpperCase()
      : "PIX";

    const targetPlan = getPlanConfig(planId);
    if (!targetPlan) {
      return res.status(400).json({ error: "Plano selecionado inválido." });
    }

    if (targetPlan.id === "enterprise") {
      const supportPhone = getSupportWhatsAppNumber();
      return res.status(200).json({
        customQuoteRequired: true,
        plan: targetPlan,
        contactUrl: `https://wa.me/${supportPhone}?text=${encodeURIComponent("Olá! Quero contratar o plano Enterprise da ZapAI (acima de 500 leads).")}`,
        message: "O plano Enterprise (acima de 500 leads) é dimensionado sob medida. Nosso consultor ativará sua conta imediatamente.",
      });
    }

    const [{ data: tenant }, currentLeads] = await Promise.all([
      supabase.from("tenants").select("*").eq("id", tenantId).maybeSingle(),
      getTenantLeadCount(tenantId),
    ]);

    if (!tenant) {
      return res.status(404).json({ error: "Organização não encontrada." });
    }

    // Impede downgrade para um plano cujo limite de leads é menor que a base atual
    if (targetPlan.maxLeads !== null && currentLeads > targetPlan.maxLeads) {
      return res.status(422).json({
        error: `Sua conta já possui ${currentLeads} leads cadastrados, acima do limite de ${targetPlan.maxLeads} leads do plano ${targetPlan.name}. Escolha um plano compatível com seu volume.`,
        code: "PLAN_CAPACITY_EXCEEDED",
        currentLeads,
        maxLeads: targetPlan.maxLeads,
      });
    }

    const amountBrl = normalizedCycle === "annual"
      ? targetPlan.priceAnnualTotal
      : targetPlan.priceMonthly;

    const provider = getActiveBillingProvider();

    // Busca dados de CPF/endereço salvos no cadastro (account_profiles)
    let profileData = {};
    try {
      const { data: profRow } = await supabase
        .from("account_profiles")
        .select("profile")
        .eq("user_id", req.user.userId)
        .maybeSingle();
      if (profRow?.profile) profileData = profRow.profile;
    } catch (_) {
      profileData = {};
    }

    const customerCpf = String(cpfCnpj || profileData.cpf || "").replace(/\D/g, "");

    // ── PROVEDOR 1: STRIPE (Oficial — Cartão de Crédito recorrente) ──
    if (provider === "stripe") {
      try {
        const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
        const params = new URLSearchParams();
        params.append("mode", "subscription");
        params.append("success_url", `${frontendUrl}/painel/configuracoes?section=billing&checkout=success&session_id={CHECKOUT_SESSION_ID}&plan=${targetPlan.id}`);
        params.append("cancel_url", `${frontendUrl}/painel/configuracoes?section=billing&checkout=canceled`);

        const canReuseStripeCustomer =
          tenant.billing_customer_id &&
          String(tenant.billing_customer_id).startsWith("cus_") &&
          (!tenant.billing_provider || tenant.billing_provider === "stripe");

        if (canReuseStripeCustomer) {
          params.append("customer", tenant.billing_customer_id);
        } else {
          params.append("customer_email", req.user.email);
        }

        params.append("client_reference_id", String(tenant.id));
        params.append("metadata[tenant_id]", String(tenant.id));
        params.append("metadata[plan_id]", targetPlan.id);
        params.append("metadata[billing_cycle]", normalizedCycle);
        params.append("subscription_data[metadata][tenant_id]", String(tenant.id));
        params.append("subscription_data[metadata][plan_id]", targetPlan.id);
        params.append("subscription_data[metadata][billing_cycle]", normalizedCycle);
        params.append("line_items[0][quantity]", "1");
        params.append("line_items[0][price_data][currency]", "brl");
        params.append("line_items[0][price_data][unit_amount]", String(Math.round(amountBrl * 100)));
        params.append("line_items[0][price_data][recurring][interval]", normalizedCycle === "annual" ? "year" : "month");
        params.append("line_items[0][price_data][product_data][name]", `ZapAI — Plano ${targetPlan.displayName}`);
        params.append("line_items[0][price_data][product_data][description]", `Limite de ${targetPlan.leadRangeLabel} · WhatsApp Cloud API + Atendente IA`);
        params.append("allow_promotion_codes", "true");
        params.append("billing_address_collection", "auto");

        const stripeResp = await axios.post(
          "https://api.stripe.com/v1/checkout/sessions",
          params.toString(),
          {
            headers: {
              Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout: 15000,
          }
        );

        const session = stripeResp.data;
        let savedInvoice = null;
        try {
          const { data: inv } = await supabase
            .from("billing_invoices")
            .insert({
              tenant_id: tenant.id,
              provider: "stripe",
              external_id: session.id,
              plan: targetPlan.id,
              billing_cycle: normalizedCycle,
              payment_method: "CREDIT_CARD",
              amount_brl: amountBrl,
              status: "pending",
              invoice_url: session.url,
            })
            .select()
            .single();
          savedInvoice = inv;
        } catch (_) {}

        return res.status(201).json({
          provider: "stripe",
          sandbox: false,
          sandboxMode: false,
          plan: targetPlan,
          billingCycle: normalizedCycle,
          paymentMethod: "CREDIT_CARD",
          amountBrl,
          amountFormatted: `R$ ${amountBrl.toFixed(2).replace(".", ",")}`,
          sessionId: session.id,
          invoiceId: savedInvoice?.id || session.id,
          checkoutUrl: session.url,
          status: "pending",
          message: "Sessão Stripe Checkout gerada com sucesso! Redirecionando para pagamento seguro...",
        });
      } catch (err) {
        const stripeMsg = err.response?.data?.error?.message || err.message;
        return res.status(502).json({
          error: `Não foi possível iniciar o Stripe Checkout: ${stripeMsg}`,
        });
      }
    }

    // ── PROVEDOR 2: ASAAS (Alternativa Brasil — PIX, Boleto e Cartão) ──
    if (provider === "asaas") {
      let customerId =
        tenant.billing_provider === "asaas" ? tenant.billing_customer_id : null;

      if ((!customerId || cpfCnpj !== undefined) && !isValidCpfCnpj(customerCpf)) {
        return res.status(400).json({
          error: "Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido para pagamento via Asaas.",
        });
      }

      try {
        const asaasUrl = getAsaasBaseUrl();
        const headers = {
          access_token: process.env.ASAAS_API_KEY,
          "Content-Type": "application/json",
        };

        if (!customerId) {
          const customerPayload = {
            name: tenant.nome || profileData.nome || req.user.email,
            email: req.user.email,
            cpfCnpj: customerCpf,
            mobilePhone: String(tenant.clinic_phone || profileData.telefone || profileData.phone || "").replace(/\D/g, "") || undefined,
            postalCode: String(profileData.cep || "").replace(/\D/g, "") || undefined,
            addressNumber: profileData.numero || profileData.number || undefined,
            externalReference: String(tenant.id),
          };
          const custResp = await axios.post(`${asaasUrl}/customers`, customerPayload, { headers, timeout: 15000 });
          customerId = custResp.data.id;
        }

        const dueDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split("T")[0];
        const subPayload = {
          customer: customerId,
          billingType: normalizedMethod,
          value: amountBrl,
          nextDueDate: dueDate,
          cycle: normalizedCycle === "annual" ? "YEARLY" : "MONTHLY",
          description: `Assinatura ZapAI — Plano ${targetPlan.displayName} (${targetPlan.leadRangeLabel})`,
          externalReference: JSON.stringify({
            tenantId: String(tenant.id),
            planId: targetPlan.id,
            billingCycle: normalizedCycle,
          }),
        };

        const subResp = await axios.post(`${asaasUrl}/subscriptions`, subPayload, { headers, timeout: 15000 });
        const subscription = subResp.data;

        const paymentsResp = await axios.get(`${asaasUrl}/subscriptions/${subscription.id}/payments`, {
          headers,
          timeout: 15000,
        });
        const firstPayment = paymentsResp.data?.data?.[0] || {};
        let pixQrCode = null;
        let pixCopyPaste = null;

        if (normalizedMethod === "PIX" && firstPayment.id) {
          try {
            const pixResp = await axios.get(`${asaasUrl}/payments/${firstPayment.id}/pixQrCode`, {
              headers,
              timeout: 10000,
            });
            pixQrCode = pixResp.data?.encodedImage || null;
            pixCopyPaste = pixResp.data?.payload || null;
          } catch (_) {
            // Ignora se QR code ainda estiver sendo gerado
          }
        }

        const invoiceRecord = {
          tenant_id: tenant.id,
          provider: "asaas",
          external_id: firstPayment.id || subscription.id,
          plan: targetPlan.id,
          billing_cycle: normalizedCycle,
          payment_method: normalizedMethod,
          amount_brl: amountBrl,
          status: "pending",
          invoice_url: firstPayment.invoiceUrl || firstPayment.bankSlipUrl || null,
          pix_qr_code: pixQrCode,
          pix_copy_paste: pixCopyPaste,
          due_date: dueDate,
          metadata: { subscriptionId: subscription.id, customerId },
        };

        let savedInvoice = null;
        try {
          const { data: inv } = await supabase.from("billing_invoices").insert(invoiceRecord).select().single();
          savedInvoice = inv;
        } catch (_) {}

        return res.status(201).json({
          provider: "asaas",
          plan: targetPlan,
          billingCycle: normalizedCycle,
          paymentMethod: normalizedMethod,
          amountBrl,
          amountFormatted: `R$ ${amountBrl.toFixed(2).replace(".", ",")}`,
          subscriptionId: subscription.id,
          invoiceId: savedInvoice?.id || firstPayment.id || subscription.id,
          paymentId: firstPayment.id || null,
          checkoutUrl: firstPayment.invoiceUrl || firstPayment.bankSlipUrl || null,
          pixQrCode,
          pixCopyPaste,
          status: "pending",
        });
      } catch (err) {
        const providerMsg = err.response?.data?.errors?.[0]?.description || err.message;
        return res.status(502).json({
          error: `Não foi possível gerar a cobrança no Asaas: ${providerMsg}`,
        });
      }
    }

    // ── PROVEDOR 3: SANDBOX / CONCIERGE EM PRODUÇÃO ───────────────
    if (isProductionConciergeFallback(provider)) {
      const supportPhone = getSupportWhatsAppNumber();
      const cycleLabel = normalizedCycle === "annual" ? "Anual" : "Mensal";
      return res.status(200).json({
        provider: "concierge",
        sandbox: false,
        sandboxMode: false,
        assistedCheckoutRequired: true,
        plan: targetPlan,
        billingCycle: normalizedCycle,
        message:
          "Pagamento automático online em ativação. Finalize sua assinatura com ativação imediata pelo nosso WhatsApp oficial.",
        contactUrl: `https://wa.me/${supportPhone}?text=${encodeURIComponent(
          `Olá! Quero contratar o plano ${targetPlan.name} (${cycleLabel}) da ZapAI.`
        )}`,
      });
    }

    const externalId = `zapai_inv_${crypto.randomUUID().slice(0, 12)}`;
    const dueDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    const pixCopyPaste = `00020126580014BR.GOV.BCB.PIX0136zapai-pagamentos-${targetPlan.id}-${externalId}5204000053039865406${amountBrl.toFixed(2)}5802BR5913ZAPAI SAAS BR6009SAO PAULO62070503***6304ABCD`;

    let savedInvoice = null;
    try {
      const { data: inv } = await supabase
        .from("billing_invoices")
        .insert({
          tenant_id: tenant.id,
          provider: "sandbox",
          external_id: externalId,
          plan: targetPlan.id,
          billing_cycle: normalizedCycle,
          payment_method: normalizedMethod,
          amount_brl: amountBrl,
          status: "pending",
          pix_copy_paste: pixCopyPaste,
          due_date: dueDate,
        })
        .select()
        .single();
      savedInvoice = inv;
    } catch (_) {}

    return res.status(201).json({
      provider: "sandbox",
      sandbox: true,
      sandboxMode: true,
      plan: targetPlan,
      billingCycle: normalizedCycle,
      paymentMethod: normalizedMethod,
      amountBrl,
      amountFormatted: `R$ ${amountBrl.toFixed(2).replace(".", ",")}`,
      externalId,
      invoiceId: savedInvoice?.id || externalId,
      pixCopyPaste,
      invoice: savedInvoice,
      status: "pending",
      message: "Cobrança gerada com sucesso! Confirme o pagamento para ativar o plano imediatamente.",
    });
  }
);

// ── POST /api/billing/confirm-sandbox (Confirmação em homologação/teste) ──
router.post("/confirm-sandbox", requireAuth, forbidViewer, async (req, res) => {
  const provider = getActiveBillingProvider();
  if (
    (process.env.NODE_ENV === "production" && !isTestEnvironment()) ||
    (provider !== "sandbox" && !isTestEnvironment() && process.env.BILLING_SANDBOX_MODE !== "true")
  ) {
    return res.status(403).json({ error: "Confirmação direta disponível apenas em modo de homologação." });
  }

  const tenantId = req.user.tenantId;
  let { invoiceId, externalId, planId, billingCycle = "monthly" } = req.body || {};
  if (!tenantId) {
    return res.status(400).json({ error: "Organização é obrigatória." });
  }

  let matchedInvoice = null;
  if (invoiceId || externalId) {
    try {
      const { data: invById } = invoiceId
        ? await supabase.from("billing_invoices").select("*").eq("id", invoiceId).eq("tenant_id", tenantId).maybeSingle()
        : { data: null };
      if (invById) {
        matchedInvoice = invById;
      } else {
        const lookupExt = externalId || invoiceId;
        const { data: invByExt } = await supabase
          .from("billing_invoices")
          .select("*")
          .eq("external_id", lookupExt)
          .eq("tenant_id", tenantId)
          .maybeSingle();
        if (invByExt) matchedInvoice = invByExt;
      }
    } catch (_) {}
  }

  if (matchedInvoice) {
    if (!planId) planId = matchedInvoice.plan;
    if (matchedInvoice.billing_cycle) billingCycle = matchedInvoice.billing_cycle;
  }

  if (!planId) {
    return res.status(400).json({ error: "Plano e organização são obrigatórios." });
  }

  const targetPlan = getPlanConfig(planId);
  const updatedTenant = await activateTenantSubscription({
    tenantId,
    planId: targetPlan.id,
    billingCycle: billingCycle === "annual" ? "annual" : "monthly",
    provider: "sandbox",
    subscriptionId: matchedInvoice?.external_id || externalId || `sub_sandbox_${Date.now()}`,
  });

  if (matchedInvoice) {
    try {
      await supabase
        .from("billing_invoices")
        .update({ status: "paid", paid_at: new Date().toISOString() })
        .eq("id", matchedInvoice.id)
        .eq("tenant_id", tenantId);
    } catch (_) {}
  } else if (externalId) {
    try {
      await supabase
        .from("billing_invoices")
        .update({ status: "paid", paid_at: new Date().toISOString() })
        .eq("external_id", externalId)
        .eq("tenant_id", tenantId);
    } catch (_) {}
  }

  const currentLeads = await getTenantLeadCount(tenantId);
  res.json({
    success: true,
    message: `Plano ${targetPlan.displayName} (${targetPlan.leadRangeLabel}) ativado com sucesso!`,
    plan: targetPlan,
    tenant: updatedTenant,
    usage: buildTenantUsageSummary(updatedTenant, currentLeads),
  });
});

// ── POST /api/billing/cancel (Cancelamento de assinatura) ─────
router.post("/cancel", requireAuth, forbidViewer, async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.status(400).json({ error: "Tenant inválido." });

  const { data: tenant } = await supabase.from("tenants").select("*").eq("id", tenantId).maybeSingle();
  if (!tenant) return res.status(404).json({ error: "Organização não encontrada." });

  const provider = tenant.billing_provider || getActiveBillingProvider();
  const subscriptionId = tenant.billing_subscription_id || null;

  try {
    await cancelRemoteSubscription({
      provider,
      subscriptionId,
      atPeriodEnd: true,
    });
  } catch (err) {
    const status = err.statusCode || 502;
    const detail = err.response?.data?.error?.message || err.response?.data?.errors?.[0]?.description || err.message;
    return res.status(status).json({
      error: `Não foi possível cancelar a renovação automática no provedor de pagamento: ${detail}`,
    });
  }

  const { error: updErr } = await supabase
    .from("tenants")
    .update({ subscription_status: "canceled_at_period_end" })
    .eq("id", tenantId);

  if (updErr) {
    return res.status(500).json({ error: "Erro ao atualizar status da assinatura." });
  }

  res.json({
    success: true,
    message: "Renovação automática cancelada. Seu acesso permanece ativo até o fim do período contratado.",
  });
});

// ── POST /api/billing/webhooks/asaas (Webhook Oficial Asaas) ──
router.post("/webhooks/asaas", async (req, res) => {
  const expectedToken = (process.env.ASAAS_WEBHOOK_TOKEN || "").trim();
  const receivedToken = String(req.headers["asaas-access-token"] || "").trim();

  if (!expectedToken) {
    if (!isTestEnvironment()) {
      return res.status(503).json({ error: "Webhook Asaas indisponível: configure ASAAS_WEBHOOK_TOKEN." });
    }
  } else {
    if (!receivedToken) {
      return res.status(401).json({ error: "Token de webhook Asaas ausente." });
    }
    const expBuf = Buffer.from(expectedToken, "utf8");
    const recBuf = Buffer.from(receivedToken, "utf8");
    if (expBuf.length !== recBuf.length || !crypto.timingSafeEqual(recBuf, expBuf)) {
      return res.status(401).json({ error: "Token de webhook Asaas inválido." });
    }
  }

  const { id: rawEventId, event, payment, subscription } = req.body || {};
  const obj = payment || subscription || null;
  if (!event || !obj) {
    return res.status(200).json({ received: true });
  }

  const eventId = rawEventId ? String(rawEventId).trim() : (obj.id ? `${event}:${obj.id}` : null);
  let ref = {};
  try {
    ref = JSON.parse(obj.externalReference || "{}");
  } catch (_) {
    ref = { tenantId: obj.externalReference };
  }

  let tenantId = ref.tenantId || null;
  let planId = ref.planId || "starter";
  let billingCycle = ref.billingCycle || "monthly";
  const subscriptionId = obj.subscription || subscription?.id || (event.startsWith("SUBSCRIPTION_") ? obj.id : null);
  const customerId = obj.customer || null;

  if (!tenantId) {
    const dbTenant = await lookupTenantByProviderRefs({
      provider: "asaas",
      subscriptionId,
      customerId,
    });
    if (dbTenant) {
      tenantId = dbTenant.id;
      if (!ref.planId && dbTenant.plan) planId = dbTenant.plan;
      if (!ref.billingCycle && dbTenant.billing_cycle) billingCycle = dbTenant.billing_cycle;
    }
  }

  const claim = await claimBillingWebhookEvent({
    provider: "asaas",
    eventId,
    eventType: event,
    payload: { event, objectId: obj.id || null, tenantId },
  });
  if (claim.duplicate) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  try {
    if (["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"].includes(event) && tenantId) {
      await activateTenantSubscription({
        tenantId,
        planId,
        billingCycle,
        provider: "asaas",
        customerId,
        subscriptionId: subscriptionId || obj.id || null,
      });

      await supabase
        .from("billing_invoices")
        .update({ status: "paid", paid_at: new Date().toISOString() })
        .eq("external_id", obj.id);
    } else if (event === "PAYMENT_OVERDUE" && tenantId) {
      await supabase
        .from("tenants")
        .update({ subscription_status: "past_due" })
        .eq("id", tenantId);

      if (payment?.id) {
        await supabase
          .from("billing_invoices")
          .update({ status: "overdue" })
          .eq("external_id", payment.id);
      }
    } else if (
      ["PAYMENT_DELETED", "PAYMENT_REFUNDED", "SUBSCRIPTION_DELETED", "SUBSCRIPTION_INACTIVATED"].includes(event) &&
      tenantId
    ) {
      await supabase
        .from("tenants")
        .update({ subscription_status: "canceled", status: "pausado" })
        .eq("id", tenantId);

      if (payment?.id) {
        await supabase
          .from("billing_invoices")
          .update({ status: event === "PAYMENT_REFUNDED" ? "refunded" : "canceled" })
          .eq("external_id", payment.id);
      }
    }
  } catch (err) {
    await releaseBillingWebhookEvent({ provider: "asaas", eventId });
    console.error("[ASAAS WEBHOOK] Erro ao processar evento:", err.message);
    return res.status(500).json({ error: "Erro ao processar pagamento." });
  }

  return res.status(200).json({ received: true });
});

// ── POST /api/billing/webhooks/stripe (Webhook Oficial Stripe) ─
router.post("/webhooks/stripe", async (req, res) => {
  const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  const sigCheck = verifyStripeWebhookSignature(req, webhookSecret);
  if (!sigCheck.ok) {
    return res.status(sigCheck.status).json({ error: sigCheck.error });
  }

  const { id: eventId, type, data } = req.body || {};
  const obj = data?.object || {};
  if (!type) {
    return res.status(200).json({ received: true });
  }

  const ctx = await resolveStripeWebhookContext(type, obj);
  const claim = await claimBillingWebhookEvent({
    provider: "stripe",
    eventId,
    eventType: type,
    payload: { type, objectId: obj.id || null, tenantId: ctx.tenantId },
  });
  if (claim.duplicate) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  try {
    const { tenantId, planId, billingCycle, customerId, subscriptionId, periodEnd } = ctx;
    const planConfig = getPlanConfig(planId);
    const defaultAmountBrl = billingCycle === "annual" ? planConfig.priceAnnualTotal : planConfig.priceMonthly;

    if (
      (type === "checkout.session.completed" && obj.payment_status === "paid") ||
      type === "checkout.session.async_payment_succeeded"
    ) {
      if (tenantId) {
        await activateTenantSubscription({
          tenantId,
          planId,
          billingCycle,
          provider: "stripe",
          customerId,
          subscriptionId: subscriptionId || obj.id || null,
          periodEnd,
        });

        await upsertStripeInvoice({
          tenantId,
          externalId: obj.id,
          planId,
          billingCycle,
          amountBrl: typeof obj.amount_total === "number" ? obj.amount_total / 100 : defaultAmountBrl,
          status: "paid",
          paidAt: new Date().toISOString(),
          metadata: { subscriptionId, stripeInvoiceId: obj.invoice || null },
        });
      }
    } else if (type === "invoice.paid" && tenantId) {
      await activateTenantSubscription({
        tenantId,
        planId,
        billingCycle,
        provider: "stripe",
        customerId,
        subscriptionId: subscriptionId || obj.id || null,
        periodEnd,
      });

      const paidAmountBrl = typeof obj.amount_paid === "number"
        ? obj.amount_paid / 100
        : typeof obj.amount_due === "number"
          ? obj.amount_due / 100
          : defaultAmountBrl;

      // Se a fatura da 1ª cobrança já foi quitada via checkout.session.completed, evita duplicar linha
      let alreadyRecordedViaSession = false;
      try {
        const { data: tenantInvoices } = await supabase
          .from("billing_invoices")
          .select("id, external_id, status, metadata")
          .eq("tenant_id", tenantId);
        const matchedSessionInv = (tenantInvoices || []).find(
          (inv) => inv.metadata?.stripeInvoiceId === obj.id && inv.status === "paid"
        );
        if (matchedSessionInv) {
          alreadyRecordedViaSession = true;
          if (obj.hosted_invoice_url) {
            await supabase
              .from("billing_invoices")
              .update({ invoice_url: obj.hosted_invoice_url })
              .eq("id", matchedSessionInv.id);
          }
        }
      } catch (_) {}

      if (!alreadyRecordedViaSession) {
        await upsertStripeInvoice({
          tenantId,
          externalId: obj.id,
          planId,
          billingCycle,
          amountBrl: paidAmountBrl,
          status: "paid",
          invoiceUrl: obj.hosted_invoice_url || null,
          paidAt: new Date().toISOString(),
          metadata: { subscriptionId, stripeInvoiceId: obj.id },
        });
      }
    } else if (type === "customer.subscription.updated" && tenantId) {
      const updates = {};
      if (periodEnd) updates.current_period_end = periodEnd;
      if (obj.cancel_at_period_end === true) {
        updates.subscription_status = "canceled_at_period_end";
      } else if (obj.status === "active") {
        updates.subscription_status = "active";
        updates.status = "ativo";
      } else if (["past_due", "unpaid"].includes(obj.status)) {
        updates.subscription_status = obj.status;
      } else if (["canceled", "incomplete_expired"].includes(obj.status)) {
        updates.subscription_status = "canceled";
        updates.status = "pausado";
      }
      if (Object.keys(updates).length > 0) {
        await supabase.from("tenants").update(updates).eq("id", tenantId);
      }
    } else if (["customer.subscription.deleted", "customer.subscription.paused"].includes(type) && tenantId) {
      await supabase
        .from("tenants")
        .update({ subscription_status: "canceled", status: "pausado" })
        .eq("id", tenantId);
    } else if (type === "invoice.payment_failed" && tenantId) {
      await supabase
        .from("tenants")
        .update({ subscription_status: "past_due" })
        .eq("id", tenantId);

      const failedAmountBrl = typeof obj.amount_due === "number" ? obj.amount_due / 100 : defaultAmountBrl;
      await upsertStripeInvoice({
        tenantId,
        externalId: obj.id,
        planId,
        billingCycle,
        amountBrl: failedAmountBrl,
        status: "failed",
        invoiceUrl: obj.hosted_invoice_url || null,
        metadata: { subscriptionId, stripeInvoiceId: obj.id },
      });
    }
  } catch (err) {
    await releaseBillingWebhookEvent({ provider: "stripe", eventId });
    console.error("[STRIPE WEBHOOK] Erro ao processar webhook Stripe:", err.message);
    return res.status(500).json({ error: "Erro ao processar webhook Stripe." });
  }

  return res.status(200).json({ received: true });
});

// ── POST /api/billing/stripe/portal (Portal do Cliente Stripe) ─
router.post("/stripe/portal", requireAuth, forbidViewer, async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.status(400).json({ error: "Tenant não identificado." });

  const { data: tenant } = await supabase.from("tenants").select("*").eq("id", tenantId).maybeSingle();
  if (!tenant) return res.status(404).json({ error: "Organização não encontrada." });

  if (!process.env.STRIPE_SECRET_KEY) {
    return res.status(400).json({ error: "Chave STRIPE_SECRET_KEY não configurada no servidor." });
  }

  const customerId = tenant.billing_customer_id;
  if (
    !customerId ||
    !String(customerId).startsWith("cus_") ||
    (tenant.billing_provider && tenant.billing_provider !== "stripe")
  ) {
    return res.status(400).json({
      error: "Sua conta ainda não possui uma assinatura Stripe ativa vinculada.",
    });
  }

  try {
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
    const params = new URLSearchParams();
    params.append("customer", customerId);
    params.append("return_url", `${frontendUrl}/painel/configuracoes?section=billing`);

    const portalResp = await axios.post(
      "https://api.stripe.com/v1/billing_portal/sessions",
      params.toString(),
      {
        headers: {
          Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        timeout: 12000,
      }
    );

    res.json({ url: portalResp.data.url });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    res.status(502).json({ error: `Erro ao abrir portal Stripe: ${msg}` });
  }
});

module.exports = {
  router,
  getActiveBillingProvider,
  getSupportedPaymentMethods,
  getTenantLeadCount,
  activateTenantSubscription,
};
