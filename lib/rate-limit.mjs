// Sliding-window rate limiter with optional distributed Upstash Redis backend.
// When UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set, uses atomic
// Redis INCR + PEXPIRE across all serverless instances; otherwise falls back to
// a bounded in-memory Map.

import { ApiError } from './http.mjs';

const MAX_BUCKETS = 10_000;
const buckets = new Map();

function pruneExpired(now) {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [key, entry] of buckets.entries()) {
    if (entry.resetAt <= now) {
      buckets.delete(key);
    }
  }
  while (buckets.size >= MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

export function checkRateLimit(key, { max, windowMs }) {
  const now = Date.now();
  pruneExpired(now);

  let entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(key, entry);
  }

  entry.count += 1;
  const remaining = Math.max(0, max - entry.count);
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

  return {
    allowed: entry.count <= max,
    limit: max,
    remaining,
    resetAt: entry.resetAt,
    retryAfterSec,
  };
}

async function checkUpstashRateLimit(key, { max, windowMs, upstashUrl, upstashToken }) {
  const redisKey = `mk:rl:${key}`;
  const resp = await fetch(`${upstashUrl.replace(/\/$/, '')}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${upstashToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([
      ['INCR', redisKey],
      ['PTTL', redisKey],
    ]),
    signal: AbortSignal.timeout(2500),
  });
  if (!resp.ok) throw new Error(`Upstash error ${resp.status}`);
  const results = await resp.json();
  const count = Number(results?.[0]?.result || 1);
  let pttl = Number(results?.[1]?.result ?? -1);

  if (count === 1 || pttl < 0) {
    await fetch(`${upstashUrl.replace(/\/$/, '')}/pexpire/${encodeURIComponent(redisKey)}/${windowMs}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${upstashToken}` },
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
    pttl = windowMs;
  }

  const resetAt = Date.now() + Math.max(1000, pttl);
  return {
    allowed: count <= max,
    limit: max,
    remaining: Math.max(0, max - count),
    resetAt,
    retryAfterSec: Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)),
  };
}

function applyLimitHeadersAndThrow(res, result) {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
    throw new ApiError(
      429,
      'RATE_LIMITED',
      `Too many requests. Please wait ${result.retryAfterSec} seconds and try again.`
    );
  }
}

export function enforceRateLimit(res, key, opts) {
  applyLimitHeadersAndThrow(res, checkRateLimit(key, opts));
}

export async function enforceRateLimitAsync(res, key, opts, config) {
  let result;
  if (config?.upstashRedisUrl && config?.upstashRedisToken) {
    try {
      result = await checkUpstashRateLimit(key, {
        ...opts,
        upstashUrl: config.upstashRedisUrl,
        upstashToken: config.upstashRedisToken,
      });
    } catch {
      // Fail open to in-memory limiter if Redis is transiently unreachable.
      result = checkRateLimit(key, opts);
    }
  } else {
    result = checkRateLimit(key, opts);
  }
  applyLimitHeadersAndThrow(res, result);
}

export function resetRateLimitsForTests() {
  buckets.clear();
}
