"use strict";
const { AsyncLocalStorage } = require('node:async_hooks');
const database = require('./database');
const { sanitizeGeminiError } = require('./aiMessageSafety');
const context = new AsyncLocalStorage();

const AI_BLOCK = Object.freeze({
  LIMIT_OR_INACTIVE: 'ai_blocked:limit_or_inactive',
  CONTROL_UNAVAILABLE: 'ai_blocked:control_unavailable',
  GLOBAL_PAUSE: 'ai_blocked:global_pause',
  TENANT_AI_INACTIVE: 'ai_blocked:tenant_ai_inactive',
  TRIAL_EXPIRED: 'ai_blocked:trial_expired',
  TENANT_PAUSED: 'ai_blocked:tenant_paused',
  TENANT_CANCELLED: 'ai_blocked:tenant_cancelled',
});
const AI_BLOCK_REASONS = Object.values(AI_BLOCK);
const MAX_INPUT_BYTES = 15 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 2048;

function limitGenerationConfig(config, defaultMax = 1024) {
  const requested = config?.maxOutputTokens;
  const maxOutputTokens = Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_OUTPUT_TOKENS)
    : defaultMax;
  return { ...config, maxOutputTokens };
}

async function reserve(tenantId) {
  if (process.env.AI_DISABLED === 'true') throw Object.assign(new Error('IA temporariamente pausada.'), { statusCode: 503, quota: true, code: AI_BLOCK.GLOBAL_PAUSE });
  if (!tenantId) throw Object.assign(new Error('Tenant obrigatório para usar IA.'), { statusCode: 403 });
  const { data, error } = await database().rpc('reserve_ai_call', { p_tenant_id: tenantId });
  if (error) throw Object.assign(new Error('Controle de uso de IA indisponível.'), { statusCode: 503, quota: true, code: AI_BLOCK.CONTROL_UNAVAILABLE });
  if (data !== true) throw Object.assign(new Error('Limite de IA atingido ou plano inativo.'), { statusCode: 429, quota: true, code: AI_BLOCK.LIMIT_OR_INACTIVE });
}

// Reserve before EVERY provider attempt: embeddings, retries, repair, memory and chat.
function quotaModel(client, tenantId, options) {
  const generationConfig = limitGenerationConfig(options.generationConfig);
  const model = client.getGenerativeModel({ ...options, generationConfig });
  function wrap(target, history, systemInstruction = options.systemInstruction) {
    return new Proxy(target, {
      get(object, name) {
        const value = object[name];
        if (typeof value !== 'function') return value;
        if (name === 'startChat') {
          return (chatOptions = {}) => {
            const config = chatOptions.generationConfig
              ? limitGenerationConfig(chatOptions.generationConfig, generationConfig.maxOutputTokens)
              : generationConfig;
            return wrap(
              value.call(object, { ...chatOptions, generationConfig: config }),
              chatOptions.history,
              chatOptions.systemInstruction
            );
          };
        }
        if (['generateContent', 'embedContent', 'sendMessage'].includes(name)) {
          return async (input, ...requestOptions) => {
            if (name === 'generateContent' && input?.generationConfig) {
              input = { ...input, generationConfig: limitGenerationConfig(input.generationConfig, generationConfig.maxOutputTokens) };
            }
            const payload = name === 'embedContent' ? input : {
              input,
              history,
              systemInstruction: input?.systemInstruction === undefined ? systemInstruction : undefined,
            };
            if (Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8') > MAX_INPUT_BYTES) {
              throw Object.assign(new Error('Conteúdo excede o limite de entrada da IA.'), { statusCode: 413 });
            }
            await reserve(typeof tenantId === 'function' ? tenantId() : tenantId);
            try {
              return await value.call(object, input, ...requestOptions);
            } catch (error) {
              throw sanitizeGeminiError(error);
            }
          };
        }
        return value.bind(object);
      },
    });
  }
  return wrap(model);
}
module.exports = { reserve, quotaModel, context, AI_BLOCK, AI_BLOCK_REASONS };
