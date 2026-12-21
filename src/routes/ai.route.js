import express from "express";
import jwt from "jsonwebtoken";
import ChatMessage from "../models/chatMessage.model.js";
import { authmiddleware } from "../middleware/auth.middleware.js";
import {
  aiChatLimiter,
  aiDailyIpLimiter,
  aiDailyGlobalLimiter,
} from "../middleware/rateLimit.middleware.js";

export const aiRouter = express.Router();

function resolveUserId(req) {
  const rawToken =
    req.body?.token ||
    req.headers.authorization?.split(" ")[1] ||
    req.cookies?.token;

  if (!rawToken) return null;
  try {
    const decoded = jwt.verify(rawToken, process.env.JWT_SECRET);
    return decoded?.userId || decoded?.id || null;
  } catch {
    return null;
  }
}

function normalizeThreadId(userId, rawThreadId) {
  if (!userId || !rawThreadId) return rawThreadId;
  return rawThreadId.startsWith(`user_${userId}`)
    ? rawThreadId
    : `user_${userId}_${rawThreadId}`;
}

/**
 * POST /api/ai/chat
 * Proxies to FastAPI ai_service (which uses Redis for active LangGraph state)
 * and persists clean transcripts in MongoDB (Option A).
 */
aiRouter.post(
  "/chat",
  aiChatLimiter,
  aiDailyIpLimiter,
  aiDailyGlobalLimiter,
  async (req, res) => {
  try {
    const aiUrl = process.env.AI_SERVICE_URL || "http://localhost:8000";
    const userId = resolveUserId(req);
    const { message, account_id, thread_id } = req.body || {};

    // Fetch recent MongoDB history so ai_service can rehydrate if Redis TTL expired
    let history = [];
    if (userId && thread_id) {
      const normalized = normalizeThreadId(userId, thread_id);
      const docs = await ChatMessage.find({
        user: userId,
        threadId: normalized,
      })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();

      history = docs.reverse().map((d) => ({
        role: d.role,
        content: d.content,
      }));
    }

    // Use the public production URL (not deployment-specific VERCEL_URL, which Vercel Authentication protects with 302)
    const expressApiUrl =
      process.env.EXPRESS_API_URL ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : `${req.protocol}://${req.get("host")}`);

    const response = await fetch(`${aiUrl}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...req.body,
        express_api_url: expressApiUrl,
        ...(history.length > 0 ? { history } : {}),
      }),
    });

    const data = await response.json();

    if (response.ok && userId && message && data?.reply && data?.thread_id) {
      await ChatMessage.insertMany([
        {
          user: userId,
          accountId: String(account_id || ""),
          threadId: data.thread_id,
          role: "user",
          content: String(message),
        },
        {
          user: userId,
          accountId: String(account_id || ""),
          threadId: data.thread_id,
          role: "assistant",
          content: String(data.reply),
        },
      ]);
    }

    return res.status(response.status).json(data);
  } catch (error) {
    console.error("AI service proxy error:", error);
    return res.status(502).json({ detail: "AI service is unreachable." });
  }
});

/**
 * GET /api/ai/threads
 * List permanent chat threads stored in MongoDB for the authenticated user.
 */
aiRouter.get("/threads", authmiddleware, async (req, res) => {
  try {
    const threads = await ChatMessage.aggregate([
      { $match: { user: req.user._id } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$threadId",
          lastMessage: { $first: "$content" },
          lastRole: { $first: "$role" },
          accountId: { $first: "$accountId" },
          updatedAt: { $first: "$createdAt" },
          messageCount: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          threadId: "$_id",
          lastMessage: 1,
          lastRole: 1,
          accountId: 1,
          updatedAt: 1,
          messageCount: 1,
        },
      },
      { $sort: { updatedAt: -1 } },
      { $limit: 30 },
    ]);

    return res.status(200).json({ threads });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/ai/history/:threadId
 * Fetch full MongoDB chat transcript for a user-owned thread.
 */
aiRouter.get("/history/:threadId", authmiddleware, async (req, res) => {
  try {
    const { threadId } = req.params;
    const messages = await ChatMessage.find({
      user: req.user._id,
      threadId,
    })
      .sort({ createdAt: 1 })
      .select("role content accountId createdAt -_id")
      .lean();

    return res.status(200).json({ threadId, messages });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
});

export default aiRouter;
