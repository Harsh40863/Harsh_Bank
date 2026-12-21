"""
Harsh Bank AI Service — Multi-Agent LangGraph State Machine
============================================================

Architecture:
  create_agent() factory → builds tool-calling agents via llm.bind_tools()
  prompt_loader          → loads only the segregated .md prompts & tools needed per turn
  Teller Agent           → user-facing, handles queries, bank spend analytics & Expense Tracker
  Underwriter Agent      → backend-only, evaluates loans & executes disbursement
  Orchestrator Graph     → routes between Teller ↔ Underwriter with Redis checkpointing
"""

from contextlib import AsyncExitStack
import os
from dotenv import load_dotenv
from langgraph.graph import StateGraph, MessagesState, START, END
from langgraph.prebuilt import ToolNode
from langgraph.checkpoint.memory import MemorySaver
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langsmith import traceable

from prompt_loader import build_teller_context, load_prompt, to_conversational_messages
from tools import (
    analyze_spending_tool,
    check_loan_tool,
    execute_loan_transfer_tool,
    request_loan_evaluation,
    mcp_add_expense_tool,
    mcp_list_expenses_tool,
    mcp_get_expenses_by_category_tool,
    mcp_get_total_expenses_tool,
    mcp_get_category_summary_tool,
    mcp_summarize_expenses_tool,
    mcp_delete_expense_tool,
    get_crypto_price_tool,
    get_stock_market_price_tool,
    get_market_overview_tool,
)

load_dotenv()


# ============================================================
# AGENT FACTORY — create_agent()
# ============================================================

def create_agent(llm, tools, system_prompt):
    """
    Build a self-contained agent graph. If tools is empty, skip bind_tools()
    to avoid provider errors and save tool-schema tokens.
    """
    llm_runner = llm.bind_tools(tools) if tools else llm

    def agent_node(state):
        system_msg = SystemMessage(content=system_prompt)
        messages = [system_msg] + state["messages"]
        response = llm_runner.invoke(messages)
        return {"messages": [response]}

    graph = StateGraph(MessagesState)
    graph.add_node("agent", agent_node)
    graph.add_edge(START, "agent")

    if tools:
        tool_node = ToolNode(tools)

        def should_continue(state):
            last_message = state["messages"][-1]
            if hasattr(last_message, "tool_calls") and last_message.tool_calls:
                return "tools"
            return END

        graph.add_node("tools", tool_node)
        graph.add_conditional_edges(
            "agent",
            should_continue,
            {"tools": "tools", END: END},
        )
        graph.add_edge("tools", "agent")
    else:
        graph.add_edge("agent", END)

    return graph.compile()


# ============================================================
# ORCHESTRATOR STATE
# ============================================================

class OrchestratorState(MessagesState):
    """Extended state for the parent multi-agent orchestration graph."""
    account_id: str
    user_token: str
    underwriter_ran: bool


# ============================================================
# LLM ENGINE & DOMAIN TOOL REGISTRY
# ============================================================

def _create_llm():
    groq_api_key = os.getenv("GROQ_API_KEY", "").strip()
    if groq_api_key:
        from langchain_groq import ChatGroq

        groq_model = os.getenv("GROQ_MODEL", "openai/gpt-oss-120b")
        print(f"✅ LLM provider: Groq ({groq_model})")
        return ChatGroq(
            model=groq_model,
            temperature=0,
        )

    from langchain_mistralai import ChatMistralAI

    mistral_model = os.getenv("MISTRAL_MODEL", "open-mistral-nemo")
    print(f"ℹ️ LLM provider: Mistral ({mistral_model})")
    return ChatMistralAI(
        model=mistral_model,
        temperature=0,
    )


llm = _create_llm()

DOMAIN_TOOLS = {
    "analytics": [analyze_spending_tool],
    "loans": [request_loan_evaluation],
    "expenses": [
        mcp_add_expense_tool,
        mcp_list_expenses_tool,
        mcp_get_expenses_by_category_tool,
        mcp_get_total_expenses_tool,
        mcp_get_category_summary_tool,
        mcp_summarize_expenses_tool,
        mcp_delete_expense_tool,
    ],
    "markets": [
        get_crypto_price_tool,
        get_stock_market_price_tool,
        get_market_overview_tool,
    ],
}


# ============================================================
# BUILD SUB-AGENTS
# ============================================================

def build_teller(system_prompt: str, tools: list):
    """Build a focused Teller agent with only the tools/prompts needed for this turn."""
    return create_agent(llm, tools=tools, system_prompt=system_prompt)


def build_underwriter(account_id: str):
    """Build an Underwriter agent using segregated underwriter.md prompt."""
    underwriter_prompt = load_prompt("underwriter", account_id=account_id)
    return create_agent(
        llm,
        tools=[check_loan_tool, execute_loan_transfer_tool],
        system_prompt=underwriter_prompt,
    )


# ============================================================
# ORCHESTRATOR NODE FUNCTIONS
# ============================================================

@traceable(run_type="chain")
def teller_node(state: OrchestratorState):
    """Teller agent node — loads only relevant .md prompts & tools for the current intent."""
    account_id = state.get("account_id", "")
    underwriter_ran = state.get("underwriter_ran", False)

    system_prompt, selected_tools, trimmed_messages, _domains = build_teller_context(
        messages=state["messages"],
        account_id=account_id,
        underwriter_ran=underwriter_ran,
        domain_tools=DOMAIN_TOOLS,
    )

    # After underwriter finishes, Teller only needs to summarize (no tools needed)
    if underwriter_ran:
        selected_tools = []
        trimmed_messages = to_conversational_messages(trimmed_messages)

    # Also sanitize history if this turn binds zero tools (strict Groq/OpenAI API validation)
    if not selected_tools:
        trimmed_messages = to_conversational_messages(trimmed_messages)

    teller = build_teller(system_prompt=system_prompt, tools=selected_tools)
    result = teller.invoke({"messages": trimmed_messages})
    new_messages = result["messages"][len(trimmed_messages):]
    return {"messages": new_messages}


@traceable(run_type="chain")
def underwriter_node(state: OrchestratorState):
    """Underwriter agent node — evaluates loan eligibility and auto-executes."""
    underwriter = build_underwriter(state.get("account_id", ""))

    # Extract only the latest customer request (never pass Teller's raw tool_calls/ToolMessages)
    last_user_text = ""
    for msg in reversed(state["messages"]):
        if isinstance(msg, HumanMessage) and isinstance(msg.content, str):
            last_user_text = msg.content
            break

    activation = HumanMessage(
        content=(
            f"A loan evaluation has been requested for account "
            f"{state.get('account_id', '')}. Customer request: {last_user_text!r}. "
            f"Proceed with check_loan_tool and, if qualified, execute automatic disbursement."
        )
    )
    messages_for_underwriter = [activation]

    result = underwriter.invoke({"messages": messages_for_underwriter})
    new_messages = result["messages"][len(messages_for_underwriter):]

    # Extract the underwriter's final text summary cleanly so Teller receives no foreign tool_calls
    underwriter_summary = ""
    for msg in reversed(new_messages):
        if isinstance(msg, AIMessage) and msg.content and not getattr(msg, "tool_calls", None):
            underwriter_summary = msg.content
            break

    if not underwriter_summary:
        underwriter_summary = "Loan evaluation completed, but no summary text was returned."

    instruction = HumanMessage(
        content=(
            f"The loan underwriter has completed the evaluation with this exact result:\n\n"
            f"{underwriter_summary}\n\n"
            f"Please summarize this result clearly and accurately for the customer."
        )
    )

    return {"messages": [instruction], "underwriter_ran": True}


# ============================================================
# ROUTING LOGIC
# ============================================================

def route_after_teller(state: OrchestratorState) -> str:
    """Route to Underwriter if request_loan_evaluation was called on this turn."""
    if state.get("underwriter_ran", False):
        return END

    last_human_idx = -1
    for i in range(len(state["messages"]) - 1, -1, -1):
        if isinstance(state["messages"][i], HumanMessage):
            last_human_idx = i
            break

    for msg in state["messages"][last_human_idx + 1:]:
        if isinstance(msg, AIMessage) and getattr(msg, "tool_calls", None):
            for tc in msg.tool_calls:
                if tc["name"] == "request_loan_evaluation":
                    return "underwriter"
    return END


# ============================================================
# BUILD THE MULTI-AGENT ORCHESTRATION GRAPH
# ============================================================

def _create_state_graph() -> StateGraph:
    graph = StateGraph(OrchestratorState)
    graph.add_node("teller", teller_node)
    graph.add_node("underwriter", underwriter_node)
    graph.add_edge(START, "teller")
    graph.add_conditional_edges(
        "teller",
        route_after_teller,
        {"underwriter": "underwriter", END: END},
    )
    graph.add_edge("underwriter", "teller")
    return graph


def build_graph(checkpointer=None):
    """Compile the parent orchestration graph with the provided or fallback checkpointer."""
    graph = _create_state_graph()
    return graph.compile(checkpointer=checkpointer or MemorySaver())


async def init_redis_graph(exit_stack: AsyncExitStack):
    """
    Initialize the orchestration graph with AsyncRedisSaver when REDIS_URL is
    configured and reachable; otherwise fall back cleanly to MemorySaver.
    """
    redis_url = os.getenv("REDIS_URL", "").strip()
    if not redis_url:
        print("ℹ️ REDIS_URL not set — LangGraph using in-memory MemorySaver.")
        return build_graph(MemorySaver()), "memory"

    try:
        from langgraph.checkpoint.redis.aio import AsyncRedisSaver

        saver_or_cm = AsyncRedisSaver.from_conn_string(redis_url)
        if hasattr(saver_or_cm, "__aenter__"):
            checkpointer = await exit_stack.enter_async_context(saver_or_cm)
        else:
            checkpointer = saver_or_cm

        if hasattr(checkpointer, "asetup"):
            await checkpointer.asetup()

        print(f"✅ LangGraph connected to Redis checkpointer ({redis_url})")
        return build_graph(checkpointer), "redis"
    except Exception as exc:
        print(f"⚠️ Redis checkpointer unavailable ({exc}) — falling back to MemorySaver.")
        return build_graph(MemorySaver()), "memory"


# Default compiled instance (used if imported outside FastAPI lifespan)
banking_graph = build_graph()
