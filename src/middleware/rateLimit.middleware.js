import { rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { getRedisClient } from "../config/redis.js";

function createLimiter({ windowMs, max, prefix, message }) {
  const redisClient = getRedisClient();

  const store = redisClient
    ? new RedisStore({
        prefix,
        sendCommand: (...args) => {
          if (redisClient.status !== "ready") {
            return Promise.reject(new Error("Redis client not ready"));
          }
          return redisClient.call(...args);
        },
      })
    : undefined;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    passOnStoreError: true,
    skip: () => process.env.NODE_ENV === "test",
    message: {
      message,
      status: false,
    },
    ...(store ? { store } : {}),
  });
}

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

// Protect AI service & Mistral LLM quota
export const aiChatLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 15,
  prefix: "rl:ai:",
  message: "Too many AI chat messages. Please wait a minute before sending more.",
});
