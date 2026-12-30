"use strict";
// Bounded LRU process-local abuse protection. Use a shared gateway/Redis for multi-instance deployments.
function rateLimit({ limit = 20, windowMs = 60000, maxKeys = 10000, keyGenerator = null } = {}) {
  const entries = new Map();
  return (req, res, next) => {
    const now = Date.now();
    for (const [k, value] of entries) {
      if (value.until <= now) entries.delete(k);
    }
    const rawKey = typeof keyGenerator === "function"
      ? keyGenerator(req)
      : (req.ip || req.socket?.remoteAddress || "unknown");
    const key = String(rawKey || "unknown");
    let entry = entries.get(key);
    if (!entry) {
      while (entries.size >= maxKeys) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      entry = { count: 0, until: now + windowMs };
      entries.set(key, entry);
    } else {
      // Refresh LRU position on active key
      entries.delete(key);
      entries.set(key, entry);
    }
    if (++entry.count > limit) {
      res.setHeader("Retry-After", Math.ceil((entry.until - now) / 1000));
      return res.status(429).json({ error: "Muitas tentativas. Aguarde antes de tentar novamente." });
    }
    next();
  };
}
module.exports = { rateLimit };
