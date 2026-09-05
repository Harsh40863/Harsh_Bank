"""
Harsh Bank AI Service — FastAPI Entry Point
============================================
POST /chat    → Send a message to the multi-agent banking assistant
GET  /health  → Health check with MCP server status
"""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from langsmith import traceable
from graph import banking_graph
from tools import current_user_token, current_account_id
from mcp_client import mcp_client
from langchain_core.messages import HumanMessage, AIMessage
from dotenv import load_dotenv
import uuid
import os

load_dotenv()

# Ensure LangSmith tracing is enabled
os.environ.setdefault("LANGSMITH_TRACING", "true")

app = FastAPI(title="Harsh Bank AI Service")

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

class ChatRequest(BaseModel):
    message: str
    account_id: str
    thread_id: str | None = None
    token: str  # User's JWT for Express API calls


class ChatResponse(BaseModel):
    reply: str
    thread_id: str


import base64
import json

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
    Sends the user message through the multi-agent orchestration graph:
      User → Teller (with MongoDB Expense Tracker tools) → (optional) Underwriter → Teller → Response
    """
    user_id = extract_user_id_from_token(request.token)

    # Strictly isolate thread_id by user_id to prevent any cross-user conversation leakage
    if user_id:
        req_thread = request.thread_id or f"sess_{uuid.uuid4().hex[:8]}"
        if not req_thread.startswith(f"user_{user_id}"):
            thread_id = f"user_{user_id}_{req_thread}"
        else:
            thread_id = req_thread
    else:
        thread_id = request.thread_id or str(uuid.uuid4())

    # Set per-request context variables so tools can read them
    current_user_token.set(request.token)
    current_account_id.set(request.account_id)

    # LangGraph config with user-isolated thread_id for state persistence
    config = {"configurable": {"thread_id": thread_id}}

    # Build input state for the orchestration graph
    input_state = {
        "messages": [HumanMessage(content=request.message)],
        "account_id": request.account_id,
        "user_token": request.token,
        "underwriter_ran": False,
    }

    # Invoke the multi-agent graph
    try:
        result = banking_graph.invoke(input_state, config=config)
    except Exception as e:
        err_msg = str(e)
        if "rate_limited" in err_msg or "429" in err_msg or "Rate limit" in err_msg:
            return ChatResponse(
                reply="⚠️ Mistral AI API Rate Limit exceeded. Please wait a moment before sending another message.",
                thread_id=thread_id
            )
        elif "invalid_request_message_order" in err_msg or "400" in err_msg:
            return ChatResponse(
                reply="⚠️ Message sequence validation error. Chat state cleared. Please start a new thread.",
                thread_id=thread_id
            )
        else:
            return ChatResponse(
                reply=f"⚠️ Chatbot Error: {err_msg}",
                thread_id=thread_id
            )

    # Extract the last AI text message (skip tool-call-only messages)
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


from mcp_client import mcp_client, server, MCP_SERVERS, UV_PATH, MCP_SERVER_URL, get_mcp_client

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
        "mcp_servers": servers_status,
    }
