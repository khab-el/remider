export class RateLimiter {
  constructor(limit, windowMs, maxEntries) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  retryAfter(key, now = performance.now()) {
    while (this.entries.size) {
      const [oldestKey, oldest] = this.entries.entries().next().value;
      if (oldest.expiresAt > now) break;
      this.entries.delete(oldestKey);
    }
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        return Math.max(1, Math.ceil((this.entries.values().next().value.expiresAt - now) / 1000));
      }
      entry = { count: 0, expiresAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= this.limit) return Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
    entry.count++;
    return 0;
  }
}
