import crypto from "crypto";
import Redis from "ioredis";

let redisClient = null;
let initialized = false;

function shouldConnectRedis() {
  if (process.env.NODE_ENV === "test" && process.env.ENABLE_REDIS_IN_TEST !== "true") {
    return false;
  }
  return Boolean(process.env.REDIS_URL || process.env.REDIS_HOST);
}

/**
 * Lazily initialize and return the shared ioredis client, or null when Redis
 * is not configured / disabled in test environments.
 */
export function getRedisClient() {
  if (initialized) {
    return redisClient;
  }
  initialized = true;

  if (!shouldConnectRedis()) {
    return null;
  }

  const options = {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy(times) {
      return Math.min(times * 500, 5000);
    },
  };

  redisClient = process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, options)
    : new Redis({
        host: process.env.REDIS_HOST || "127.0.0.1",
        port: Number(process.env.REDIS_PORT || 6379),
        ...options,
      });

  redisClient.on("connect", () => {
    console.log("✅ Express connected to Redis");
  });

  redisClient.on("error", (err) => {
    // Keep Express alive and fall back cleanly to MongoDB if Redis is temporarily down
    if (process.env.NODE_ENV !== "test") {
      console.warn("⚠️ Redis error (falling back gracefully):", err.message);
    }
  });

  return redisClient;
}

export function isRedisReady() {
  const client = getRedisClient();
  return Boolean(client && client.status === "ready");
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function cacheGet(key) {
  if (!isRedisReady()) return null;
  try {
    const raw = await redisClient.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function cacheSet(key, value, ttlSeconds = 60) {
  if (!isRedisReady()) return false;
  try {
    await redisClient.set(key, JSON.stringify(value), "EX", ttlSeconds);
    return true;
  } catch {
    return false;
  }
}

export async function cacheDel(...keys) {
  if (!isRedisReady() || keys.length === 0) return false;
  try {
    await redisClient.del(...keys);
    return true;
  } catch {
    return false;
  }
}

export async function invalidateAccountCaches(accountId) {
  if (!accountId) return;
  const id = String(accountId);
  await cacheDel(
    `cache:balance:${id}`,
    `cache:analytics:${id}`,
    `cache:loan_elig:${id}`
  );
}

/**
 * Acquire a short-lived atomic distributed lock in Redis.
 * Returns a lock token string if acquired, null if already locked,
 * or "NO_REDIS" when Redis is offline so callers can continue safely.
 */
export async function acquireLock(key, ttlMs = 15000) {
  if (!isRedisReady()) return "NO_REDIS";
  const token = crypto.randomUUID();
  try {
    const res = await redisClient.set(key, token, "PX", ttlMs, "NX");
    return res === "OK" ? token : null;
  } catch {
    return "NO_REDIS";
  }
}

export async function releaseLock(key, token) {
  if (!token || token === "NO_REDIS" || !isRedisReady()) return;
  const lua = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;
  try {
    await redisClient.eval(lua, 1, key, token);
  } catch {
    // Lock will expire automatically via PX TTL
  }
}
