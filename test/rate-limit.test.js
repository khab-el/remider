import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/rate-limit.js';

test('rate limit isolates users, expires windows, and bounds stored keys', () => {
  const limit = new RateLimiter(2, 1000, 2);
  assert.equal(limit.retryAfter(1, 0), 0);
  assert.equal(limit.retryAfter(1, 0), 0);
  assert.equal(limit.retryAfter(1, 0), 1);
  assert.equal(limit.retryAfter(2, 100), 0);
  assert.equal(limit.retryAfter(3, 100), 1);
  assert.equal(limit.entries.size, 2);
  assert.equal(limit.retryAfter(3, 1000), 0);
  assert.equal(limit.retryAfter(1, 1100), 0);
  assert.equal(limit.entries.size, 2);
});
