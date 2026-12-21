"""
Segregated Markdown Prompt Loader & Dynamic Context Selector
=============================================================
Loads only the .md prompt modules and LangChain tools needed for the
current user intent, and trims older conversation history safely to
minimize LLM context-window usage.
"""

from functools import lru_cache
from pathlib import Path
import re
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

PROMPTS_DIR = Path(__file__).resolve().parent / "prompts"

DOMAIN_PATTERNS: dict[str, re.Pattern] = {
    "markets": re.compile(
        r"\b(crypto|bitcoin|btc|eth|ethereum|solana|sol|doge|xrp|ada|stock|stocks|"
        r"share|shares|market|markets|nifty|sensex|aapl|nvda|tsla|msft|reliance|"
        r"tcs|infy|ticker|coin|price|prices)\b",
        re.IGNORECASE,
    ),
    "loans": re.compile(
        r"\b(loan|loans|borrow|borrowing|eligible|eligibility|repay|repayment|"
        r"underwriter|disburse|credit\s+volume)\b",
        re.IGNORECASE,
    ),
    "analytics": re.compile(
        r"\b(analytics|ledger|bank\s+spend|bank\s+spending|spending\s+report|"
        r"account\s+spending|chart|debit)\b",
        re.IGNORECASE,
    ),
    "expenses": re.compile(
        r"\b(expense|expenses|spent|spend|spending|log|logged|record|groceries|"
        r"food|travel|rent|category|categories|delete|bill|dinner|lunch|coffee|"
        r"shopping|utilities|entertainment|health|tracker|summarize|summary|taxi)\b",
        re.IGNORECASE,
    ),
}

DOMAIN_PROMPT_FILES: dict[str, str] = {
    "expenses": "expenses",
    "analytics": "banking_analytics",
    "markets": "market_prices",
    "loans": "loans_handoff",
}

TOOL_TO_DOMAIN: dict[str, str] = {
    "analyze_spending_tool": "analytics",
    "request_loan_evaluation": "loans",
    "mcp_add_expense_tool": "expenses",
    "mcp_list_expenses_tool": "expenses",
    "mcp_get_expenses_by_category_tool": "expenses",
    "mcp_get_total_expenses_tool": "expenses",
    "mcp_get_category_summary_tool": "expenses",
    "mcp_summarize_expenses_tool": "expenses",
    "mcp_delete_expense_tool": "expenses",
    "get_crypto_price_tool": "markets",
    "get_stock_market_price_tool": "markets",
    "get_market_overview_tool": "markets",
}


@lru_cache(maxsize=16)
def _read_prompt_file(name: str) -> str:
    path = PROMPTS_DIR / f"{name}.md"
    return path.read_text(encoding="utf-8").strip()


def load_prompt(name: str, **variables: str) -> str:
    """Load a Markdown prompt by name and substitute simple {key} placeholders."""
    text = _read_prompt_file(name)
    for key, value in variables.items():
        text = text.replace(f"{{{key}}}", str(value))
    return text


def classify_domains(messages: list, underwriter_ran: bool = False) -> list[str]:
    """Infer only the active domain(s) needed for the current turn."""
    if underwriter_ran:
        return ["loans"]

    last_human_text = ""
    for msg in reversed(messages):
        if isinstance(msg, HumanMessage):
            last_human_text = msg.content if isinstance(msg.content, str) else str(msg.content)
            break

    matched: list[str] = []
    for domain, pattern in DOMAIN_PATTERNS.items():
        if pattern.search(last_human_text):
            matched.append(domain)

    # Generic "spend/spending" without explicit bank/ledger/analytics could mean either
    if "expenses" in matched and "analytics" not in matched:
        if re.search(r"\b(spend|spending)\b", last_human_text, re.IGNORECASE) and re.search(
            r"\b(bank|account)\b", last_human_text, re.IGNORECASE
        ):
            matched.append("analytics")

    if matched:
        return matched

    # Follow-up message (e.g. "yes", "in USD", "delete it"): reuse recent tool domain
    for msg in reversed(messages[-6:]):
        if isinstance(msg, AIMessage) and getattr(msg, "tool_calls", None):
            for tc in msg.tool_calls:
                domain = TOOL_TO_DOMAIN.get(tc.get("name", ""))
                if domain and domain not in matched:
                    matched.append(domain)
            if matched:
                return matched
        elif isinstance(msg, ToolMessage) and getattr(msg, "name", None):
            domain = TOOL_TO_DOMAIN.get(msg.name)
            if domain:
                return [domain]

    return []


def to_conversational_messages(messages: list) -> list:
    """
    Strip ToolMessages and tool_calls so messages can safely be sent to an LLM
    with no tools bound (or across agents with different tool schemas) without
    triggering provider 400 message-sequence validation errors.
    """
    clean: list = []
    for msg in messages:
        if isinstance(msg, HumanMessage):
            clean.append(msg)
        elif isinstance(msg, AIMessage):
            if getattr(msg, "tool_calls", None):
                if msg.content:
                    clean.append(AIMessage(content=msg.content))
            elif msg.content:
                clean.append(AIMessage(content=msg.content))
    return clean


def trim_conversation(messages: list, max_messages: int = 16) -> list:
    """Keep the most recent messages while starting cleanly on a HumanMessage."""
    if len(messages) <= max_messages:
        return messages

    start_idx = len(messages) - max_messages
    while start_idx < len(messages) and not isinstance(messages[start_idx], HumanMessage):
        start_idx += 1

    if start_idx >= len(messages):
        # Fallback: find the last HumanMessage so we never pass an invalid sequence
        for idx in range(len(messages) - 1, -1, -1):
            if isinstance(messages[idx], HumanMessage):
                return messages[idx:]
        return messages[-max_messages:]

    return messages[start_idx:]


def build_teller_context(
    messages: list,
    account_id: str,
    underwriter_ran: bool,
    domain_tools: dict[str, list],
    max_messages: int = 16,
) -> tuple[str, list, list, list[str]]:
    """
    Build the minimal system prompt, tool subset, and trimmed message window
    for the current turn.
    """
    domains = classify_domains(messages, underwriter_ran=underwriter_ran)
    prompt_sections = [load_prompt("core_teller", account_id=account_id)]
    selected_tools: list = []

    if not domains:
        prompt_sections.append(load_prompt("general_capabilities"))
    else:
        for domain in domains:
            prompt_name = DOMAIN_PROMPT_FILES.get(domain)
            if prompt_name:
                prompt_sections.append(load_prompt(prompt_name, account_id=account_id))
            selected_tools.extend(domain_tools.get(domain, []))

    trimmed = trim_conversation(messages, max_messages=max_messages)
    system_prompt = "\n\n".join(prompt_sections)
    return system_prompt, selected_tools, trimmed, domains
