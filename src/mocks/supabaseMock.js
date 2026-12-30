"use strict";

// Minimal in-memory Supabase mock to support integration tests.
const tenants = [
  {
    id: 1,
    nome: "Tenant Test",
    phone_number_id: "TEST_PHONE_ID",
    wa_access_token: "TEST_TOKEN",
    clinic_phone: "5511999999999",
    plan: "starter",
    status: "ativo",
    max_leads: 150,
    is_ai_active: true,
    prompt_text: "Você é uma assistente de atendimento via WhatsApp.",
  },
];

const users_whatsapp = [];
const messages = [];
const whatsapp_message_processing = [];
const whatsapp_outbox = [];
const billing_invoices = [];
const billing_webhook_events = [];
const account_profiles = [];
const account_registrations = [];
const ai_usage = [];
const users = [
  {
    id: 1,
    tenant_id: 1,
    email: "teste@teste.com",
    nome: "Usuário Teste",
    // hash da senha "teste1234"
    password_hash: "$2a$12$rKsqdCRtaFZZttQc51sIT.bFNw6BKXYg0xNOj7A4J4vIa/3nhwYfe",
    role: "owner",
    is_active: true,
  },
];
const knowledge_base = [];
let messageIdCounter = 1;

const DAILY_LIMITS = {
  trial: 150,
  basic: 600,
  starter: 600,
  growth: 1500,
  pro: 3000,
  enterprise: 6000,
};

function tableRows(table) {
  if (table === "tenants") return tenants;
  if (table === "users_whatsapp") return users_whatsapp;
  if (table === "messages") return messages;
  if (table === "whatsapp_message_processing") return whatsapp_message_processing;
  if (table === "whatsapp_outbox") return whatsapp_outbox;
  if (table === "billing_invoices") return billing_invoices;
  if (table === "billing_webhook_events") return billing_webhook_events;
  if (table === "account_profiles") return account_profiles;
  if (table === "account_registrations") return account_registrations;
  if (table === "ai_usage") return ai_usage;
  if (table === "users") return users;
  if (table === "knowledge_base") return knowledge_base;
  return [];
}

function applyFilters(rows, filters) {
  return rows.filter((row) => {
    for (const filter of filters) {
      if (filter.op === "eq" && String(row[filter.field]) !== String(filter.value)) return false;
      if (filter.op === "in" && !filter.value.some((value) => String(value) === String(row[filter.field]))) return false;
      if (filter.op === "not_null" && (row[filter.field] === null || row[filter.field] === undefined)) return false;
    }
    return true;
  });
}

function createSelectBuilder(table, selectOptions = {}) {
  const state = {
    filters: [],
    orderField: null,
    ascending: true,
    limitCount: null,
    range: null,
    head: Boolean(selectOptions?.head),
  };

  const builder = {
    in(field, values) {
      state.filters.push({ op: "in", field, value: values });
      return builder;
    },
    eq(field, value) {
      state.filters.push({ op: "eq", field, value });
      return builder;
    },
    not(field, operator, value) {
      if (operator === "is" && value === null) {
        state.filters.push({ op: "not_null", field });
      }
      return builder;
    },
    order(field, options = {}) {
      state.orderField = field;
      state.ascending = options.ascending !== false;
      return builder;
    },
    limit(count) {
      state.limitCount = count;
      return builder;
    },
    range(start, end) {
      state.range = [start, end];
      return builder;
    },
    async maybeSingle() {
      const { data, error } = await builder.execute();
      return { data: data?.[0] || null, error };
    },
    async single() {
      const { data, error } = await builder.execute();
      return { data: data?.[0] || null, error };
    },
    async execute() {
      let data = applyFilters([...tableRows(table)], state.filters);
      const totalCount = data.length;

      if (state.orderField) {
        data.sort((a, b) => {
          const left = a[state.orderField] || "";
          const right = b[state.orderField] || "";
          if (left < right) return state.ascending ? -1 : 1;
          if (left > right) return state.ascending ? 1 : -1;
          return 0;
        });
      }

      if (typeof state.limitCount === "number") data = data.slice(0, state.limitCount);
      if (state.range) data = data.slice(state.range[0], state.range[1] + 1);
      return { data: state.head ? null : data, error: null, count: totalCount };
    },
    then(resolve, reject) {
      return builder.execute().then(resolve, reject);
    },
  };

  return builder;
}

function createInsertBuilder(table, payload) {
  const rows = Array.isArray(payload) ? payload : [payload];

  if (table === "billing_webhook_events") {
    for (const item of rows) {
      const dup = billing_webhook_events.some(
        (r) => String(r.provider) === String(item.provider) && String(r.event_id) === String(item.event_id)
      );
      if (dup) {
        const dupErr = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
        return {
          select: () => ({ single: async () => ({ data: null, error: dupErr }) }),
          then: (resolve, reject) => Promise.resolve({ data: null, error: dupErr }).then(resolve, reject),
        };
      }
    }
  }

  const inserted = rows.map((item) => {
    if (table === "users_whatsapp") {
      const row = {
        id: users_whatsapp.length + 1,
        nome: "Contato",
        is_ai_active: true,
        status_kanban: "Novo",
        created_at: new Date().toISOString(),
        ...item,
      };
      users_whatsapp.push(row);
      return row;
    }

    if (table === "messages") {
      const row = {
        id: messageIdCounter++,
        ...item,
        created_at: new Date().toISOString(),
      };
      messages.push(row);
      return row;
    }

    const row = { id: tableRows(table).length + 1, created_at: new Date().toISOString(), ...item };
    tableRows(table).push(row);
    return row;
  });

  return {
    select() {
      return this;
    },
    async single() {
      return { data: inserted[0] || null, error: null };
    },
    then(resolve, reject) {
      return Promise.resolve({ data: inserted, error: null }).then(resolve, reject);
    },
  };
}

function createUpsertBuilder(table, payload, options = {}) {
  const rows = Array.isArray(payload) ? payload : [payload];
  const conflictKeys = String(options.onConflict || "id")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  const allRows = tableRows(table);
  const out = [];
  for (const item of rows) {
    const existing = allRows.find((r) => conflictKeys.every((k) => String(r[k]) === String(item[k])));
    if (existing) {
      if (!options.ignoreDuplicates) Object.assign(existing, item);
      out.push(existing);
    } else {
      const row = { id: allRows.length + 1, created_at: new Date().toISOString(), ...item };
      allRows.push(row);
      out.push(row);
    }
  }
  return {
    select: () => this,
    single: async () => ({ data: out[0] || null, error: null }),
    then: (resolve, reject) => Promise.resolve({ data: out, error: null }).then(resolve, reject),
  };
}

function createUpdateBuilder(table, payload) {
  const state = { filters: [] };

  const builder = {
    eq(field, value) {
      state.filters.push({ op: "eq", field, value });
      return builder;
    },
    select() {
      return builder;
    },
    async single() {
      const data = applyFilters(tableRows(table), state.filters);
      for (const row of data) Object.assign(row, payload);
      return { data: data[0] || null, error: null };
    },
    async execute() {
      const data = applyFilters(tableRows(table), state.filters);
      for (const row of data) Object.assign(row, payload);
      return { data, error: null };
    },
    then(resolve, reject) {
      return builder.execute().then(resolve, reject);
    },
  };

  return builder;
}

function createDeleteBuilder(table) {
  const state = { filters: [] };

  const builder = {
    eq(field, value) {
      state.filters.push({ op: "eq", field, value });
      return builder;
    },
    select() {
      return builder;
    },
    async single() {
      const allRows = tableRows(table);
      const matches = applyFilters(allRows, state.filters);
      for (const row of matches) {
        const idx = allRows.indexOf(row);
        if (idx !== -1) allRows.splice(idx, 1);
      }
      return { data: matches[0] || null, error: null };
    },
    async execute() {
      const allRows = tableRows(table);
      const matches = applyFilters(allRows, state.filters);
      for (const row of matches) {
        const idx = allRows.indexOf(row);
        if (idx !== -1) allRows.splice(idx, 1);
      }
      return { data: matches, error: null };
    },
    then(resolve, reject) {
      return builder.execute().then(resolve, reject);
    },
  };

  return builder;
}

function from(table) {
  return {
    select(_cols, options) {
      return createSelectBuilder(table, options);
    },
    insert(payload) {
      return createInsertBuilder(table, payload);
    },
    upsert(payload, options) {
      return createUpsertBuilder(table, payload, options);
    },
    update(payload) {
      return createUpdateBuilder(table, payload);
    },
    delete() {
      return createDeleteBuilder(table);
    },
  };
}

async function rpc(name, args = {}) {
  if (name === "match_knowledge") return { data: [], error: null };
  if (name === "reserve_ai_call") {
    const tenantId = args?.p_tenant_id;
    const account = tenants.find((t) => String(t.id) === String(tenantId));
    if (!account || !["trial", "ativo"].includes(account.status)) {
      return { data: false, error: null };
    }
    if (account.status === "trial" && (!account.trial_ends_at || Date.parse(account.trial_ends_at) <= Date.now())) {
      return { data: false, error: null };
    }
    const dailyLimit = account.status === "trial"
      ? DAILY_LIMITS.trial
      : (DAILY_LIMITS[String(account.plan || "").toLowerCase()] || 0);
    if (dailyLimit <= 0) return { data: false, error: null };

    const now = new Date();
    const currentDay = now.toISOString().slice(0, 10);
    const currentMinute = new Date(Math.floor(now.getTime() / 60000) * 60000).toISOString();
    let usage = ai_usage.find((u) => String(u.tenant_id) === String(tenantId) && u.day === currentDay);
    if (!usage) {
      usage = { tenant_id: account.id, day: currentDay, calls: 1, minute: currentMinute, minute_calls: 1 };
      ai_usage.push(usage);
      return { data: true, error: null };
    }
    const minuteMatches = usage.minute === currentMinute;
    if (usage.calls >= dailyLimit || (minuteMatches && usage.minute_calls >= 60)) {
      return { data: false, error: null };
    }
    usage.calls += 1;
    usage.minute = currentMinute;
    usage.minute_calls = minuteMatches ? usage.minute_calls + 1 : 1;
    return { data: true, error: null };
  }
  return { data: [], error: null };
}

const auth = {
  admin: {
    async updateUserById() {
      return { data: {}, error: null };
    },
  },
};

function reset() {
  users_whatsapp.length = 0;
  messages.length = 0;
  whatsapp_message_processing.length = 0;
  whatsapp_outbox.length = 0;
  billing_invoices.length = 0;
  billing_webhook_events.length = 0;
  account_profiles.length = 0;
  account_registrations.length = 0;
  ai_usage.length = 0;
  knowledge_base.length = 0;
  if (tenants[0]) {
    tenants[0].plan = "starter";
    tenants[0].status = "ativo";
    tenants[0].max_leads = 150;
    tenants[0].is_ai_active = true;
    delete tenants[0].trial_ends_at;
  }
  messageIdCounter = 1;
}

module.exports = {
  from,
  auth,
  messages,
  reset,
  rpc,
  tenants,
  users,
  users_whatsapp,
  whatsapp_message_processing,
  whatsapp_outbox,
  billing_invoices,
  billing_webhook_events,
  account_profiles,
  account_registrations,
  ai_usage,
  knowledge_base,
};
