"use strict";
const express = require('express');
const database = require('../utils/database');
const { requireAuth } = require('../middleware/authMiddleware');
const { getTenantMaxLeads } = require('../utils/plans');
const { AI_BLOCK, AI_BLOCK_REASONS } = require('../utils/aiQuota');
const router = express.Router();

const DAILY_AI_LIMITS = {
  trial: 150,
  basic: 600,
  starter: 600,
  growth: 1500,
  pro: 3000,
  enterprise: 6000,
};

const AI_BLOCK_LABELS = {
  [AI_BLOCK.LIMIT_OR_INACTIVE]: 'A reserva de IA foi recusada por limite de uso ou plano inativo.',
  [AI_BLOCK.CONTROL_UNAVAILABLE]: 'O controle de uso de IA estava indisponível.',
  [AI_BLOCK.GLOBAL_PAUSE]: 'A IA estava pausada na plataforma.',
  [AI_BLOCK.TENANT_AI_INACTIVE]: 'A IA estava desativada nesta empresa.',
  [AI_BLOCK.TRIAL_EXPIRED]: 'O período de teste estava encerrado.',
  [AI_BLOCK.TENANT_PAUSED]: 'A assinatura estava pausada.',
  [AI_BLOCK.TENANT_CANCELLED]: 'A assinatura estava cancelada.',
};

async function loadWhatsAppSendAlerts(db, tenantId, now) {
  const list = () => db.from('whatsapp_outbox')
    .select('id, patient_id, state, delivery_status, confirmation_until, updated_at')
    .eq('tenant_id', tenantId);
  const [dispatch, delivery] = await Promise.all([
    list().in('state', ['sending', 'unknown', 'failed']).order('updated_at', { ascending: false }).limit(25),
    list().eq('delivery_status', 'failed').order('updated_at', { ascending: false }).limit(25),
  ]);
  const cutoff = now - 30 * 86400000;
  return [...(dispatch.data || []), ...(delivery.data || [])].flatMap(row => {
    const timestamp = Date.parse(row.updated_at);
    if (!row.patient_id || !(timestamp >= cutoff && timestamp <= now)) return [];
    if (row.state === 'sending' && !(Date.parse(row.confirmation_until) <= now)) return [];
    const unknown = row.state === 'sending' || row.state === 'unknown';
    return [{
      id: `alert:whatsapp_send:${row.id}`,
      type: 'channelAlert',
      severity: 'critical',
      title: unknown ? 'Envio WhatsApp sem confirmação' : 'Falha no envio pelo WhatsApp',
      text: unknown
        ? 'Confira a conversa no WhatsApp antes de reenviar a mensagem.'
        : 'Abra a conversa para verificar a mensagem e decidir como continuar o atendimento.',
      created_at: row.updated_at,
      patient_id: row.patient_id,
      href: `/painel/chat?patientId=${encodeURIComponent(row.patient_id)}`,
    }];
  });
}

function resolveDailyAiLimit(tenant) {
  if (!tenant) return 0;
  if (tenant.status === 'trial') return DAILY_AI_LIMITS.trial;
  return DAILY_AI_LIMITS[String(tenant.plan || '').toLowerCase()] || 600;
}

function buildOperationalAlerts({ tenant, aiCallsToday = 0, leadsCount = 0, metaAuthError = false, now = Date.now() }) {
  if (!tenant) return [];
  const alerts = [];
  const ts = new Date(now).toISOString();

  if (tenant.status === 'pausado') {
    alerts.push({
      id: `alert:paused:${tenant.id}`,
      type: 'billingAlert',
      severity: 'critical',
      title: 'Assinatura pausada',
      text: 'Seu atendimento automático está pausado. Regularize seu plano para reativar os disparos.',
      created_at: ts,
      href: '/painel/configuracoes?section=billing',
    });
  } else if (tenant.subscription_status === 'past_due') {
    alerts.push({
      id: `alert:past_due:${tenant.id}`,
      type: 'billingAlert',
      severity: 'warning',
      title: 'Pagamento pendente',
      text: 'Há uma cobrança em aberto. Atualize seu pagamento para evitar a suspensão do atendimento.',
      created_at: ts,
      href: '/painel/configuracoes?section=billing',
    });
  }

  if (tenant.status === 'trial' && tenant.trial_ends_at) {
    const endMs = Date.parse(tenant.trial_ends_at);
    if (Number.isFinite(endMs)) {
      if (endMs <= now) {
        alerts.push({
          id: `alert:trial_expired:${tenant.id}`,
          type: 'billingAlert',
          severity: 'critical',
          title: 'Período de teste encerrado',
          text: 'Seu período gratuito terminou. Escolha um plano para continuar respondendo seus clientes com IA.',
          created_at: ts,
          href: '/painel/configuracoes?section=billing',
        });
      } else if (endMs - now <= 48 * 60 * 60 * 1000) {
        alerts.push({
          id: `alert:trial_expiring:${tenant.id}`,
          type: 'billingAlert',
          severity: 'warning',
          title: 'Período de teste expirando em breve',
          text: 'Faltam menos de 48 horas no seu teste gratuito. Ative um plano para não interromper o bot.',
          created_at: ts,
          href: '/painel/configuracoes?section=billing',
        });
      }
    }
  }

  const dailyLimit = resolveDailyAiLimit(tenant);
  if (dailyLimit > 0 && aiCallsToday >= dailyLimit * 0.9) {
    const pct = Math.min(100, Math.round((aiCallsToday / dailyLimit) * 100));
    const reached = aiCallsToday >= dailyLimit;
    alerts.push({
      id: `alert:ai_quota:${reached ? '100' : '90'}:${tenant.id}`,
      type: 'quotaAlert',
      severity: reached ? 'critical' : 'warning',
      title: reached ? 'Cota diária de IA atingida' : `Cota diária de IA em ${pct}%`,
      text: reached
        ? `Você atingiu ${aiCallsToday}/${dailyLimit} chamadas de IA hoje. Faça upgrade para manter respostas automáticas.`
        : `Sua operação já utilizou ${aiCallsToday} de ${dailyLimit} chamadas de IA hoje.`,
      created_at: ts,
      href: '/painel/configuracoes?section=billing',
    });
  }

  const maxLeads = getTenantMaxLeads(tenant);
  if (maxLeads && maxLeads > 0 && leadsCount >= maxLeads * 0.9) {
    const pct = Math.min(100, Math.round((leadsCount / maxLeads) * 100));
    const reached = leadsCount >= maxLeads;
    alerts.push({
      id: `alert:leads_limit:${reached ? '100' : '90'}:${tenant.id}`,
      type: 'leadLimitAlert',
      severity: reached ? 'critical' : 'warning',
      title: reached ? 'Limite de leads do plano atingido' : `Limite de leads em ${pct}%`,
      text: reached
        ? `Sua base chegou a ${leadsCount}/${maxLeads} leads. Novos contatos entram com IA pausada até o upgrade.`
        : `Você já ocupa ${leadsCount} de ${maxLeads} leads do seu plano atual.`,
      created_at: ts,
      href: '/painel/configuracoes?section=billing',
    });
  }

  if (metaAuthError) {
    alerts.push({
      id: `alert:meta_token:${tenant.id}`,
      type: 'channelAlert',
      severity: 'critical',
      title: 'Token do WhatsApp Meta inválido ou expirado',
      text: 'A Meta recusou o Access Token configurado. Atualize o token permanente em Canais.',
      created_at: ts,
      href: '/painel/canais',
    });
  }

  return alerts;
}

function buildNotifications(messages, contacts, now = Date.now(), operationalAlerts = []) {
  const names = new Map(contacts.map(p => [`${p.tenant_id}:${p.id}`, p.nome || 'Contato sem nome']));
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  const recent = date => Number.isFinite(Date.parse(date)) && Date.parse(date) >= cutoff && Date.parse(date) <= now;
  const notifications = [...operationalAlerts, ...contacts.filter(p => recent(p.created_at)).map(p => ({
    id: `contact:${p.id}`, type: 'newConversation', title: 'Novo contato no CRM',
    text: `${p.nome || 'Contato sem nome'} foi adicionado ao CRM.`,
    created_at: p.created_at, patient_id: p.id,
    href: `/painel/crm/contato/${encodeURIComponent(p.id)}`,
  }))];
  for (const message of messages) {
    if (message.origin !== 'user' || !message.patient_id || !recent(message.created_at)) continue;
    const name = names.get(`${message.tenant_id}:${message.patient_id}`) || 'Cliente';
    notifications.push({ id: `message:${message.id}`, type: 'newMessages',
      title: `Mensagem de ${name}`, text: String(message.texto || 'Mensagem recebida no WhatsApp').slice(0, 240),
      created_at: message.created_at, patient_id: message.patient_id,
      href: `/painel/chat?patientId=${encodeURIComponent(message.patient_id)}` });
  }
  return notifications.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 100);
}

router.get('/', requireAuth, async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId && req.user.role !== 'super_admin') return res.status(403).json({ error: 'Empresa não identificada.' });
  const db = database();
  const scoped = query => tenantId ? query.eq('tenant_id', tenantId) : query;
  try {
    const [messageResult, contactResult] = await Promise.all([
      scoped(db.from('messages').select('id, patient_id, tenant_id, texto, origin, created_at').eq('origin', 'user'))
        .order('created_at', { ascending: false }).limit(100),
      scoped(db.from('users_whatsapp').select('id, tenant_id, nome, created_at'))
        .order('created_at', { ascending: false }).limit(100),
    ]);
    if (messageResult.error || contactResult.error) throw new Error('query failed');
    const messages = messageResult.data || [];
    const contacts = contactResult.data || [];
    const known = new Set(contacts.map(p => String(p.id)));
    const missingIds = [...new Set(messages.map(m => m.patient_id).filter(id => id && !known.has(String(id))))];
    if (missingIds.length) {
      const result = await scoped(db.from('users_whatsapp').select('id, tenant_id, nome, created_at').in('id', missingIds));
      if (result.error) throw new Error('contact query failed');
      contacts.push(...(result.data || []));
    }

    let operationalAlerts = [];
    if (tenantId) {
      try {
        const todayUtc = new Date().toISOString().slice(0, 10);
        const [tenantRes, leadsCountRes, aiUsageRes, metaErrRes, aiBlockRes] = await Promise.all([
          db.from('tenants').select('id, status, plan, max_leads, trial_ends_at, subscription_status').eq('id', tenantId).maybeSingle(),
          db.from('users_whatsapp').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
          db.from('ai_usage').select('calls').eq('tenant_id', tenantId).eq('day', todayUtc).maybeSingle(),
          db.from('whatsapp_message_processing').select('id, last_error').eq('tenant_id', tenantId).eq('status', 'failed').order('updated_at', { ascending: false }).limit(5),
          db.from('whatsapp_message_processing').select('id, patient_id, last_error, updated_at')
            .eq('tenant_id', tenantId).eq('status', 'failed').in('last_error', AI_BLOCK_REASONS)
            .order('updated_at', { ascending: false }).limit(20),
        ]);
        const tenantRow = tenantRes?.data || null;
        const leadsCount = typeof leadsCountRes?.count === 'number'
          ? leadsCountRes.count
          : (Array.isArray(leadsCountRes?.data) ? leadsCountRes.data.length : contacts.length);
        const aiCallsToday = Number(aiUsageRes?.data?.calls || 0);
        const metaAuthError = Array.isArray(metaErrRes?.data) && metaErrRes.data.some(r => /meta_auth_error/i.test(String(r.last_error || '')));
        operationalAlerts = buildOperationalAlerts({ tenant: tenantRow, aiCallsToday, leadsCount, metaAuthError });
        const seenContacts = new Set();
        const cutoff = Date.now() - 30 * 86400000;
        for (const row of aiBlockRes.data || []) {
          const reason = AI_BLOCK_LABELS[row.last_error];
          if (!reason || !row.patient_id || !(Date.parse(row.updated_at) >= cutoff) || seenContacts.has(row.patient_id)) continue;
          seenContacts.add(row.patient_id);
          operationalAlerts.push({
            id: `alert:ai_block:${row.id}`,
            type: 'quotaAlert',
            severity: 'critical',
            title: 'Mensagem sem resposta automática',
            text: `${reason} Abra a conversa para verificar se o contato precisa de atendimento.`,
            created_at: row.updated_at,
            patient_id: row.patient_id,
            href: `/painel/chat?patientId=${encodeURIComponent(row.patient_id)}`,
          });
        }
        if (process.env.WHATSAPP_DURABLE_QUEUE === 'true') {
          operationalAlerts.push(...await loadWhatsAppSendAlerts(db, tenantId, Date.now()));
        }
      } catch (_) {
        operationalAlerts = [];
      }
    }

    res.set('Cache-Control', 'no-store');
    res.json({ notifications: buildNotifications(messages, contacts, Date.now(), operationalAlerts) });
  } catch {
    res.status(503).json({ error: 'Não foi possível atualizar as notificações. Tente novamente.' });
  }
});
module.exports = { router, buildNotifications, buildOperationalAlerts };
