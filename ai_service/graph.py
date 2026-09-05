"""
Harsh Bank AI Service — Multi-Agent LangGraph State Machine
============================================================

Architecture:
  create_agent() factory → builds tool-calling agents via llm.bind_tools()
  Teller Agent         → user-facing, handles queries, bank spend analytics & Remote MCP Expense Tracker
  Underwriter Agent    → backend-only, evaluates loans & executes disbursement
  Orchestrator Graph   → routes between Teller ↔ Underwriter

Usage:
  agent = create_agent(llm, tools=[...], system_prompt="...")
  result = agent.invoke({"messages": [{"role": "user", "content": "..."}]})
"""

from langgraph.graph import StateGraph, MessagesState, START, END
from langgraph.prebuilt import ToolNode
from langgraph.checkpoint.memory import MemorySaver
from langchain_mistralai import ChatMistralAI
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langsmith import traceable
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
import os
from dotenv import load_dotenv

load_dotenv()


# ============================================================
# AGENT FACTORY — create_agent()
# ============================================================

def create_agent(llm, tools, system_prompt):
    """
    Build a self-contained tool-calling agent with llm.bind_tools().

    Args:
        llm:           The ChatModel instance (e.g. ChatMistralAI)
        tools:         List of LangChain @tool-decorated functions
        system_prompt: System instruction string for the agent

    Returns:
        A compiled LangGraph that supports agent.invoke({"messages": [...]})
    """

    # Bind tools to the LLM so it can generate tool_calls
    llm_with_tools = llm.bind_tools(tools)

    # ---- Model Node ----
    # Prepends the system prompt, then calls the LLM with tools bound
    def agent_node(state):
        system_msg = SystemMessage(content=system_prompt)
        messages = [system_msg] + state["messages"]
        response = llm_with_tools.invoke(messages)
        return {"messages": [response]}

    # ---- Tool Execution Node ----
    tool_node = ToolNode(tools)

    # ---- Conditional Routing ----
    # If the LLM returned tool_calls → execute them
    # If it returned a plain text response → we're done
    def should_continue(state):
        last_message = state["messages"][-1]
        if hasattr(last_message, "tool_calls") and last_message.tool_calls:
            return "tools"
        return END

    # ---- Assemble the ReAct loop ----
    graph = StateGraph(MessagesState)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", tool_node)

    graph.add_edge(START, "agent")
    graph.add_conditional_edges(
        "agent",
        should_continue,
        {"tools": "tools", END: END},
    )
    graph.add_edge("tools", "agent")  # Tool results feed back to agent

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
# LLM ENGINE
# ============================================================

MISTRAL_MODEL = os.getenv("MISTRAL_MODEL", "open-mistral-nemo")

llm = ChatMistralAI(
    model=MISTRAL_MODEL,
    temperature=0,
)


# ============================================================
# SYSTEM PROMPTS
# ============================================================

TELLER_PROMPT = """You are HarshBot, Harsh Bank's friendly and intelligent AI Assistant.

CAPABILITIES:
1. General Banking: Answer questions about accounts, transfers, and banking services.
2. Bank Account Analytics: Analyze banking ledger spending using analyze_spending_tool.
3. Personal Expense Tracker (MongoDB Database): Manage the user's permanent, isolated personal expenses:
   - Add/Log expenses: mcp_add_expense_tool(amount, category, date, subcategory, note)
   - View expense list / history: mcp_list_expenses_tool(start_date, end_date)
   - Filter by category: mcp_get_expenses_by_category_tool(category)
   - Total tracked spending: mcp_get_total_expenses_tool()
   - Category breakdown & summary: mcp_get_category_summary_tool()
   - Date range summary: mcp_summarize_expenses_tool(start_date, end_date, category)
   - Delete an expense: mcp_delete_expense_tool(expense_id)
4. Real-Time Crypto & Stock Market Pricer (MCP Server):
   - Cryptocurrency live prices: get_crypto_price_tool(symbol, currency)
   - Stock & Market Index live prices: get_stock_market_price_tool(symbol)
   - Global market overview: get_market_overview_tool()
5. Loan Evaluation: Route loan requests to the Underwriter via request_loan_evaluation.

CRITICAL RULES:
1. EXPENSE MEMORY & DATABASE SOURCE OF TRUTH:
   All personal expenses are stored permanently in the user's MongoDB database. Whenever the user asks about their expenses (e.g. "what are my expenses?", "what did I spend?", "show my expenses", "did I add an expense?", "what was the expense I logged earlier?", "my expense summary", "how much did I spend on Food?"):
   - You MUST ALWAYS CALL mcp_list_expenses_tool() or mcp_get_total_expenses_tool() or mcp_get_expenses_by_category_tool() to fetch their real records from the database.
   - NEVER say you don't know, forgot, or that there are no messages in the chat history without checking the database tools first!
2. When the user mentions a new expense to record (e.g. "I spent ₹500 on groceries", "add an expense of 500 for taxi", "log 1200 rent"), call mcp_add_expense_tool.
3. When the user asks for crypto prices (e.g. "Bitcoin price", "ETH in INR", "Solana"), call get_crypto_price_tool.
4. When the user asks for stock prices or market indices (e.g. "AAPL price", "Reliance stock", "Nifty 50"), call get_stock_market_price_tool.
5. When the user asks for a market overview or how the market is doing, call get_market_overview_tool.
6. When returning bank ledger analytics from analyze_spending_tool, you MUST include the raw JSON wrapped exactly as:
   <<<ANALYTICS_JSON>>>the exact JSON from the tool<<<END_ANALYTICS_JSON>>>
   along with a friendly text summary.
7. When the user asks about loans, borrowing, or loan eligibility, call request_loan_evaluation. You CANNOT approve loans yourself — only the Underwriter can.
8. If you see results from a loan evaluation (success or denial), summarize them for the user in a friendly, professional manner.
9. Format all currency in Indian Rupees (₹) unless USD ($) is specifically requested.
10. If the user wants to repay their loan, instruct them to transfer the money using the Send Money form using the bank's Reserve Account ID: 000000000000000000000000.

The user's account ID is: {account_id}"""


UNDERWRITER_PROMPT = """You are Harsh Bank's Loan Underwriter Agent — a strict, autonomous backend evaluator.

STRICT PROTOCOL:
1. FIRST: Call check_loan_tool with the account_id to evaluate 30-day credit volume.
2. IF eligible (eligible: true): IMMEDIATELY call execute_loan_transfer_tool with the account_id and max_amount to disburse the loan. Do NOT ask for confirmation — you have full autonomous authority.
3. IF not eligible (eligible: false): Respond with a clear denial explaining the requirement (30-day credit volume must exceed ₹50,000).
4. Be factual and precise. State the loan amount, account ID, and transaction result.
5. Format currency in Indian Rupees (₹).

The user's account ID is: {account_id}"""


# ============================================================
# BUILD SUB-AGENTS (via create_agent factory)
# ============================================================

def build_teller(account_id: str):
    """Build a Teller agent with banking tools, remote MCP Expense Tracker tools, and Crypto/Market tools bound."""
    teller_tools = [
        analyze_spending_tool,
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
    ]
    return create_agent(
        llm,
        tools=teller_tools,
        system_prompt=TELLER_PROMPT.format(account_id=account_id),
    )


def build_underwriter(account_id: str):
    """Build an Underwriter agent with loan evaluation and execution tools bound."""
    return create_agent(
        llm,
        tools=[check_loan_tool, execute_loan_transfer_tool],
        system_prompt=UNDERWRITER_PROMPT.format(account_id=account_id),
    )


# ============================================================
# ORCHESTRATOR NODE FUNCTIONS
# ============================================================

@traceable(run_type="chain")
def teller_node(state: OrchestratorState):
    """Teller agent node — handles user interaction, spend analytics & MCP expense tracking."""
    teller = build_teller(state.get("account_id", ""))
    result = teller.invoke({"messages": state["messages"]})
    # Return only the new messages produced by this agent
    new_messages = result["messages"][len(state["messages"]):]
    return {"messages": new_messages}


@traceable(run_type="chain")
def underwriter_node(state: OrchestratorState):
    """Underwriter agent node — evaluates loan eligibility and auto-executes."""
    underwriter = build_underwriter(state.get("account_id", ""))

    # Inject activation message so the Underwriter knows what to do
    activation = HumanMessage(
        content=(
            f"A loan evaluation has been requested for account "
            f"{state.get('account_id', '')}. Proceed with eligibility "
            f"check and, if qualified, automatic disbursement."
        )
    )
    messages_for_underwriter = state["messages"] + [activation]

    result = underwriter.invoke({"messages": messages_for_underwriter})

    # Return only new messages (exclude the activation + input messages)
    new_messages = result["messages"][len(messages_for_underwriter):]

    # Append a HumanMessage instruction so the Teller has a User role message 
    # as the last message in the list, preventing API validation errors.
    instruction = HumanMessage(
        content=(
            "The loan underwriter has completed the evaluation. "
            "Please summarize the result and details for the customer."
        )
    )
    new_messages.append(instruction)

    return {"messages": new_messages, "underwriter_ran": True}


# ============================================================
# ROUTING LOGIC
# ============================================================

def route_after_teller(state: OrchestratorState) -> str:
    """
    Decide next step after the Teller finishes:
      • If underwriter already ran → END (teller is giving final summary)
      • If request_loan_evaluation was called → route to Underwriter
      • Otherwise → END
    """
    if state.get("underwriter_ran", False):
        return END

    # Find the last HumanMessage to scope our search to current turn only
    last_human_idx = -1
    for i in range(len(state["messages"]) - 1, -1, -1):
        if isinstance(state["messages"][i], HumanMessage):
            last_human_idx = i
            break

    # Check messages from this turn for the handoff tool call
    for msg in state["messages"][last_human_idx + 1 :]:
        if isinstance(msg, AIMessage) and getattr(msg, "tool_calls", None):
            for tc in msg.tool_calls:
                if tc["name"] == "request_loan_evaluation":
                    return "underwriter"
    return END


# ============================================================
# BUILD THE MULTI-AGENT ORCHESTRATION GRAPH
# ============================================================

def build_graph():
    """Compile the parent orchestration graph with MemorySaver checkpointer."""
    graph = StateGraph(OrchestratorState)

    # Nodes
    graph.add_node("teller", teller_node)
    graph.add_node("underwriter", underwriter_node)

    # Edges
    graph.add_edge(START, "teller")
    graph.add_conditional_edges(
        "teller",
        route_after_teller,
        {"underwriter": "underwriter", END: END},
    )
    graph.add_edge("underwriter", "teller")

    # Compile with in-memory checkpointer for thread persistence
    checkpointer = MemorySaver()
    return graph.compile(checkpointer=checkpointer)


# ---- Singleton compiled graph instance ----
banking_graph = build_graph()
