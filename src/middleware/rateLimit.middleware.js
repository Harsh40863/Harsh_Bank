import { getRedisClient, isRedisReady } from "../config/redis.js";

const INCR_WITH_EXPIRE_LUA = `
  local current = redis.call("INCR", KEYS[1])
  if current == 1 then
    redis.call("PEXPIRE", KEYS[1], ARGV[1])
  end
  local pttl = redis.call("PTTL", KEYS[1])
  if pttl < 0 then
    redis.call("PEXPIRE", KEYS[1], ARGV[1])
    pttl = tonumber(ARGV[1])
  end
  return { current, pttl }
`;

const memoryBuckets = new Map();
const MAX_MEMORY_BUCKETS = 10000;

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function getClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  const firstForwarded = typeof forwarded === "string"
    ? forwarded.split(",")[0].trim()
    : "";
  const raw = firstForwarded || req.ip || req.socket?.remoteAddress || "unknown";
  return raw.replace(/^::ffff:/, "");
}

function getUtcDayInfo(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const nextMidnightMs = Date.UTC(year, d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return {
    dayKey: `${year}-${month}-${day}`,
    ttlMs: Math.max(1000, nextMidnightMs - nowMs),
    resetEpochSec: Math.ceil(nextMidnightMs / 1000),
  };
}

function shouldSkipRateLimit() {
  return process.env.NODE_ENV === "test" && process.env.ENABLE_RATE_LIMIT_IN_TEST !== "true";
}

function incrementMemoryBucket(key, ttlMs, fixedResetAtMs = null) {
  const now = Date.now();
  if (memoryBuckets.size > MAX_MEMORY_BUCKETS) {
    for (const [k, v] of memoryBuckets.entries()) {
      if (v.resetAtMs <= now) memoryBuckets.delete(k);
    }
  }

  let bucket = memoryBuckets.get(key);
  if (!bucket || bucket.resetAtMs <= now) {
    bucket = {
      count: 0,
      resetAtMs: fixedResetAtMs ?? now + ttlMs,
    };
    memoryBuckets.set(key, bucket);
  }

  bucket.count += 1;
  return {
    count: bucket.count,
    pttlMs: Math.max(1000, bucket.resetAtMs - now),
  };
}

async function ensureRedisReady(timeoutMs = 1500) {
  const client = getRedisClient();
  if (!client) return false;
  if (client.status === "ready") return true;
  if (client.status === "end" || client.status === "close") return false;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off("ready", onReady);
      client.off("error", onError);
      resolve(ok);
    };
    const onReady = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(client.status === "ready"), timeoutMs);
    client.once("ready", onReady);
    client.once("error", onError);
  });
}

async function incrementCounter(key, ttlMs, fixedResetAtMs = null) {
  // Wait briefly on serverless cold starts so even the first request counts in Redis
  try {
    const ready = isRedisReady() || (await ensureRedisReady(1500));
    if (ready) {
      const client = getRedisClient();
      const result = await client.eval(INCR_WITH_EXPIRE_LUA, 1, key, String(ttlMs));
      const count = Number(result?.[0] ?? 1);
      const pttlMs = Math.max(1000, Number(result?.[1] ?? ttlMs));
      return { count, pttlMs };
    }
  } catch {
    // Fall back cleanly to in-memory counter if Redis is transiently unreachable
  }

  return incrementMemoryBucket(key, ttlMs, fixedResetAtMs);
}

function createLimiter({
  windowMs,
  max,
  prefix,
  message,
  headerPrefix = "X-RateLimit",
  dailyUtc = false,
  global = false,
}) {
  return async (req, res, next) => {
    if (shouldSkipRateLimit()) {
      return next();
    }

    const nowMs = Date.now();
    const dayInfo = dailyUtc ? getUtcDayInfo(nowMs) : null;
    const ttlMs = dayInfo ? dayInfo.ttlMs : windowMs;
    const fixedResetAtMs = dayInfo ? dayInfo.resetEpochSec * 1000 : null;
    const scope = global ? "all" : getClientIp(req);
    const key = dayInfo
      ? `${prefix}${dayInfo.dayKey}:${scope}`
      : `${prefix}${scope}`;

    const { count, pttlMs } = await incrementCounter(key, ttlMs, fixedResetAtMs);
    const remaining = Math.max(0, max - count);
    const retryAfterSec = Math.max(1, Math.ceil(pttlMs / 1000));
    const resetEpochSec = dayInfo
      ? dayInfo.resetEpochSec
      : Math.ceil((nowMs + pttlMs) / 1000);

    res.set(`${headerPrefix}-Limit`, String(max));
    res.set(`${headerPrefix}-Remaining`, String(remaining));
    res.set(`${headerPrefix}-Reset`, String(resetEpochSec));

    if (count > max) {
      res.set("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        message,
        status: false,
        retryAfterSeconds: retryAfterSec,
      });
    }

    return next();
  };
}

const AI_RATE_LIMIT_PER_MIN = parsePositiveInt(process.env.AI_RATE_LIMIT_PER_MIN, 5);
const AI_DAILY_IP_LIMIT = parsePositiveInt(process.env.AI_DAILY_IP_LIMIT, 20);
const AI_DAILY_GLOBAL_LIMIT = parsePositiveInt(process.env.AI_DAILY_GLOBAL_LIMIT, 100);

// Strict brute-force protection for login/register
export const authLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  prefix: "rl:auth:",
  message: "Too many authentication attempts from this IP. Please try again later.",
});

// Transfer spam protection
export const transactionLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 20,
  prefix: "rl:tx:",
  message: "Too many transfer requests. Please slow down and try again shortly.",
});

// Layer 1: Per-IP burst protection for AI chat (default: 5 req/min)
export const aiChatLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: AI_RATE_LIMIT_PER_MIN,
  prefix: "rl:ai:min:",
  message: `AI chat rate limit exceeded (${AI_RATE_LIMIT_PER_MIN} messages/minute per IP). Please wait a moment.`,
});

// Layer 2: Per-IP daily quota for AI chat (default: 20 req/day UTC)
export const aiDailyIpLimiter = createLimiter({
  windowMs: 24 * 60 * 60 * 1000,
  max: AI_DAILY_IP_LIMIT,
  prefix: "rl:ai:day:",
  headerPrefix: "X-AI-Daily-IP",
  dailyUtc: true,
  message: `Daily AI limit reached for your IP (${AI_DAILY_IP_LIMIT} messages/day). Resets at 00:00 UTC.`,
});

// Layer 3: Global daily cap across all users so rotating IPs cannot drain the API token (default: 100 req/day UTC)
export const aiDailyGlobalLimiter = createLimiter({
  windowMs: 24 * 60 * 60 * 1000,
  max: AI_DAILY_GLOBAL_LIMIT,
  prefix: "rl:ai:global:",
  headerPrefix: "X-AI-Daily-Global",
  dailyUtc: true,
  global: true,
  message: `Daily demo AI quota exhausted (${AI_DAILY_GLOBAL_LIMIT} total messages/day). Resets at 00:00 UTC.`,
});
