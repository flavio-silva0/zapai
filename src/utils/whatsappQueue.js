"use strict";

const MAX_PREPARATION_ATTEMPTS = 5;
const MAX_SEND_ATTEMPTS = 4;
const LEASE_RENEWAL_MS = 15000;
const POLL_MS = 1000;
const DELIVERY_STATES = new Set(["sent", "delivered", "read", "failed"]);
const CORRELATION = /^zapai:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createWhatsAppQueue({ db, normalizePhone, prepare, send, onMessage, onOutcomes, delayBetween }) {
  async function rpc(name, args) {
    const query = db.rpc(name, args);
    const { data, error } = await (typeof query.abortSignal === "function"
      ? query.abortSignal(AbortSignal.timeout(10000))
      : query);
    if (error) throw new Error(`Operação da fila indisponível: ${name}`);
    return data;
  }

  async function acceptWebhook(body, debounceMs) {
    const events = [];
    const statuses = [];
    for (const entry of body.entry || []) {
      for (const { value } of entry.changes || []) {
        const channel = value?.metadata?.phone_number_id;
        if (typeof channel !== "string" || !channel) continue;
        for (const original of value.messages || []) {
          if (typeof original?.id !== "string" || !original.id || typeof original.from !== "string" || !original.from) continue;
          const phone = normalizePhone(original.from);
          if (!phone) continue;
          const contact = (value.contacts || []).find(item => item.wa_id === original.from) ||
            (value.contacts?.length === 1 ? value.contacts[0] : null);
          const { id, from, type, text, audio, image, document, location, interactive, button, reaction } = original;
          events.push({
            channel,
            phone,
            debounce_ms: type === "audio" ? 16000 : debounceMs,
            payload: {
              channel,
              contactName: typeof contact?.profile?.name === "string" ? contact.profile.name.slice(0, 180) : null,
              message: { id, from, type, text, audio, image, document, location, interactive, button, reaction },
            },
          });
        }
        for (const status of value.statuses || []) {
          if (typeof status.id !== "string" || !status.id || !DELIVERY_STATES.has(status.status)) continue;
          statuses.push({ channel, status });
        }
      }
    }
    if (events.length) await rpc("enqueue_whatsapp_events", { p_events: events });
    for (const { channel, status } of statuses) {
      const result = await rpc("record_whatsapp_delivery", {
        p_channel: channel,
        p_id: CORRELATION.exec(status.biz_opaque_callback_data)?.[1] || null,
        p_wamid: status.id,
        p_status: status.status,
        p_error: Number.isInteger(status.errors?.[0]?.code) ? status.errors[0].code : null,
      });
      if (result?.message) onMessage(result.message);
    }
  }

  async function processNext() {
    const turn = await rpc("claim_whatsapp_turn");
    if (!turn) return false;
    const lease = { p_turn: turn.id, p_lease: turn.lease_token };
    let leaseLost = false;
    let renewing = false;
    const heartbeat = setInterval(async () => {
      if (renewing || leaseLost) return;
      renewing = true;
      try {
        if (!await rpc("renew_whatsapp_turn", lease)) leaseLost = true;
      } catch {
        leaseLost = true;
      } finally {
        renewing = false;
      }
    }, LEASE_RENEWAL_MS);
    heartbeat.unref();

    function assertLease(result = true) {
      if (leaseLost || result === null || result === false) throw new Error("Reserva da fila indisponível.");
      return result;
    }

    async function finish(outcomes, retrySeconds = null) {
      if (leaseLost) return false;
      const completed = await rpc("finish_whatsapp_turn", {
        ...lease, p_outcomes: outcomes, p_retry_seconds: retrySeconds,
      });
      if (completed && retrySeconds === null) onOutcomes(turn, outcomes);
      return completed;
    }

    let outcomes = turn.reply_outcomes;
    let staged = Boolean(outcomes);
    let afterSend;
    try {
      if (!outcomes) {
        const reply = await prepare(turn, async (event, patientId, text) => {
          assertLease();
          const result = assertLease(await rpc("store_whatsapp_inbound", {
            ...lease, p_wamid: event.message.id, p_patient: patientId, p_text: text,
          }));
          if (result.inserted) onMessage(result.message);
        });
        outcomes = reply.outcomes;
        if (!reply.texts.length) {
          await finish(outcomes);
          return true;
        }
        assertLease(await rpc("stage_whatsapp_reply", {
          ...lease, p_patient: reply.patientId, p_channel: reply.channel, p_texts: reply.texts, p_outcomes: outcomes,
        }));
        staged = true;
        afterSend = reply.afterSend;
        if (reply.delay > 0) await sleep(reply.delay);
      }
      while (!leaseLost) {
        const outgoing = assertLease(await rpc("begin_whatsapp_send", lease));
        if (outgoing.action === "next") continue;
        if (outgoing.action === "wait") {
          await finish([], 5);
          break;
        }
        if (outgoing.action === "done" || outgoing.action === "stop") {
          const accepted = outgoing.action === "done";
          const completed = await finish(outcomes.map(outcome => outcome.status === "awaiting_send" ? {
            ...outcome,
            status: accepted || outgoing.reason === "human_takeover" ? "answered" : "failed",
            reason: accepted ? outcome.reason : outgoing.reason || "send_failed",
          } : outcome));
          if (completed && accepted && afterSend) await afterSend();
          break;
        }
        // The provider call is never replayed when its acceptance is uncertain.
        assertLease();
        let wamid;
        let retrySeconds = null;
        let reason = null;
        try {
          wamid = await send(turn, outgoing, async () => {
            assertLease();
            try {
              assertLease(await rpc("renew_whatsapp_turn", lease));
            } catch (error) {
              leaseLost = true;
              throw error;
            }
          });
        } catch (error) {
          if (error.code === "META_ACCEPTANCE_UNKNOWN") {
            await finish([], 5);
            break;
          }
          if (["META_RATE_LIMIT", "WA_CHANNEL_LOOKUP_FAILED"].includes(error.code) && outgoing.attempts < MAX_SEND_ATTEMPTS) {
            retrySeconds = error.retrySeconds || 2 ** outgoing.attempts;
          }
          const reasons = {
            META_AUTH_ERROR: "meta_auth_error",
            META_RATE_LIMIT: "meta_rate_limit",
            META_WINDOW_24H: "meta_window_24h",
            META_NOT_CONFIGURED: "meta_not_configured",
            WA_CHANNEL_LOOKUP_FAILED: "whatsapp_channel_lookup_failed",
          };
          reason = reasons[error.code] || "meta_send_rejected";
        }
        assertLease();
        const result = assertLease(await rpc("checkpoint_whatsapp_send", {
          ...lease, p_id: outgoing.id, p_wamid: wamid || null, p_retry_seconds: retrySeconds, p_reason: reason,
        }));
        if (result.message) onMessage(result.message);
        if (result.accepted) await sleep(delayBetween());
      }
    } catch {
      console.warn("[WHATSAPP QUEUE] Falha ao processar turno", { turnId: turn.id, attempt: turn.attempts });
      const backoff = Math.min(60, 2 ** turn.attempts);
      await finish([], !staged && turn.attempts >= MAX_PREPARATION_ATTEMPTS ? null : backoff);
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  function start(concurrency = 4) {
    let stopped = false;
    const timers = new Set();
    const active = new Set();
    const schedule = delay => {
      if (stopped) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        let nextDelay = POLL_MS;
        const work = processNext()
          .then(processed => { if (processed) nextDelay = 0; })
          .catch(() => console.warn("[WHATSAPP QUEUE] Armazenamento da fila indisponível."))
          .finally(() => { active.delete(work); schedule(nextDelay); });
        active.add(work);
      }, delay);
      timers.add(timer);
    };
    for (let i = 0; i < concurrency; i++) schedule(i * (POLL_MS / concurrency));
    return {
      stop() {
        stopped = true;
        for (const timer of timers) clearTimeout(timer);
        return Promise.allSettled(active);
      },
    };
  }

  return { acceptWebhook, processNext, start };
}

module.exports = { createWhatsAppQueue };
