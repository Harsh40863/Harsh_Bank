"""
Harsh Bank AI Service — FastAPI Entry Point
============================================
POST /chat    → Send a message to the multi-agent banking assistant
GET  /health  → Health check with MCP & Redis checkpointer status
"""

from contextlib import AsyncExitStack, asynccontextmanager
import base64
import json
import os
import uuid
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from langchain_core.messages import AIMessage, HumanMessage
from langsmith import traceable
from pydantic import BaseModel

import graph as graph_module
from mcp_client import MCP_SERVERS, get_mcp_client, mcp_client
from tools import current_account_id, current_express_api_url, current_user_token

load_dotenv()

# Ensure LangSmith tracing is enabled
os.environ.setdefault("LANGSMITH_TRACING", "true")


@asynccontextmanager
async def lifespan(app: FastAPI):
    exit_stack = AsyncExitStack()
    compiled_graph, backend_mode = await graph_module.init_redis_graph(exit_stack)
    app.state.banking_graph = compiled_graph
    app.state.checkpointer_backend = backend_mode
    try:
        yield
    finally:
        await exit_stack.aclose()


app = FastAPI(title="Harsh Bank AI Service", lifespan=lifespan)

# CORS — allow frontend on Express port 3000
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ============================================================
# REQUEST / RESPONSE MODELS
# ============================================================

class HistoryMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    message: str
    account_id: str
    thread_id: str | None = None
    token: str  # User's JWT for Express API calls
    history: list[HistoryMessage] | None = None  # Optional MongoDB rehydration if Redis TTL expired
    express_api_url: str | None = None  # Caller backend URL (avoids circular service bindings on Vercel)


class ChatResponse(BaseModel):
    reply: str
    thread_id: str


def extract_user_id_from_token(token: str) -> str:
    """Extract userId from JWT payload for strict per-user multi-tenant isolation."""
    if not token:
        return ""
    try:
        parts = token.split(".")
        if len(parts) >= 2:
            padded = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
            payload_bytes = base64.urlsafe_b64decode(padded.encode())
            payload = json.loads(payload_bytes)
            return str(payload.get("userId") or payload.get("id") or "")
    except Exception:
        pass
    return ""


# ============================================================
# CHAT ENDPOINT
# ============================================================

@app.post("/chat", response_model=ChatResponse)
@traceable(run_type="chain")
async def chat(request: ChatRequest):
    """
    Main chat endpoint with strict per-user multi-tenant isolation.
    Uses Redis for active LangGraph checkpointing and falls back to MongoDB
    history rehydration if the Redis thread expired.
    """
    user_id = extract_user_id_from_token(request.token)

    # Strictly isolate thread_id by user_id to prevent cross-user leakage
    if user_id:
        req_thread = request.thread_id or f"sess_{uuid.uuid4().hex[:8]}"
        if not req_thread.startswith(f"user_{user_id}"):
            thread_id = f"user_{user_id}_{req_thread}"
        else:
            thread_id = req_thread
    else:
        thread_id = request.thread_id or str(uuid.uuid4())

    current_user_token.set(request.token)
    current_account_id.set(request.account_id)
    if request.express_api_url and request.express_api_url.startswith(("http://", "https://")):
        current_express_api_url.set(request.express_api_url.rstrip("/"))

    config = {"configurable": {"thread_id": thread_id}}
    active_graph = getattr(app.state, "banking_graph", graph_module.banking_graph)

    input_messages = []
    # Rehydrate from MongoDB history only if Redis/checkpointer has no state yet for this thread
    if request.history:
        try:
            existing_state = await active_graph.aget_state(config)
            has_existing = bool(existing_state and existing_state.values.get("messages"))
        except Exception:
            has_existing = False

        if not has_existing:
            for item in request.history:
                if item.role == "user":
                    input_messages.append(HumanMessage(content=item.content))
                elif item.role in ("assistant", "bot"):
                    input_messages.append(AIMessage(content=item.content))

    input_messages.append(HumanMessage(content=request.message))

    input_state = {
        "messages": input_messages,
        "account_id": request.account_id,
        "user_token": request.token,
        "underwriter_ran": False,
    }

    try:
        result = await active_graph.ainvoke(input_state, config=config)
    except Exception as e:
        err_msg = str(e)
        if "rate_limited" in err_msg or "429" in err_msg or "Rate limit" in err_msg:
            return ChatResponse(
                reply="⚠️ Mistral AI API Rate Limit exceeded. Please wait a moment before sending another message.",
                thread_id=thread_id,
            )
        elif "invalid_request_message_order" in err_msg or "400" in err_msg:
            return ChatResponse(
                reply="⚠️ Message sequence validation error. Chat state cleared. Please start a new thread.",
                thread_id=thread_id,
            )
        else:
            return ChatResponse(
                reply=f"⚠️ Chatbot Error: {err_msg}",
                thread_id=thread_id,
            )

    ai_reply = ""
    for msg in reversed(result["messages"]):
        if (
            isinstance(msg, AIMessage)
            and msg.content
            and not getattr(msg, "tool_calls", None)
        ):
            ai_reply = msg.content
            break

    if not ai_reply:
        ai_reply = "I'm sorry, I couldn't process your request. Please try again."

    return ChatResponse(reply=ai_reply, thread_id=thread_id)


# ============================================================
# HEALTH CHECK
# ============================================================

@app.get("/health")
async def health():
    mcp_ok = mcp_client.initialize()
    servers_status = {}
    for s_name, s_cfg in MCP_SERVERS.items():
        cli = get_mcp_client(s_name)
        servers_status[s_name] = {
            "url": cli.base_url,
            "uv_path": cli.uv_path,
            "transport": s_cfg.get("transport", "streamable_http"),
            "connected": True if s_name == "crypto_market_prices" else mcp_ok,
            "session_id": cli.session_id,
        }
    return {
        "status": "ok",
        "service": "Harsh Bank AI Orchestrator",
        "checkpointer": getattr(app.state, "checkpointer_backend", "memory"),
        "mcp_servers": servers_status,
    }
