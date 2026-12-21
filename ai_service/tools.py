"""
Harsh Bank AI Service — LangChain Tool Definitions
===================================================
Each tool wraps an HTTP call to either the Express API or the remote MCP ExpenseTracker server,
and is decorated with both @tool (LangChain) and @traceable (LangSmith)
for full observability on the LangChain dashboard.
"""

import httpx
import os
import uuid
import json
import contextvars
from langchain_core.tools import tool
from langsmith import traceable
from dotenv import load_dotenv
from mcp_client import (
    mcp_client,
    server,
    crypto_server,
    MCP_SERVERS,
    UV_PATH,
    MCP_SERVER_URL,
    fetch_crypto_price,
    fetch_stock_price,
    fetch_market_overview,
)

load_dotenv()

EXPRESS_API_URL = os.getenv("EXPRESS_API_URL", "http://localhost:3000")
SYSTEM_USER_TOKEN = os.getenv("SYSTEM_USER_TOKEN", "")

# ============================================================
# PER-REQUEST CONTEXT (async-safe via contextvars)
# ============================================================
# Set by FastAPI before each graph invocation so that tools
# can access the current user's JWT and account without polluting
# tool function signatures visible to the LLM.

current_user_token = contextvars.ContextVar("current_user_token", default="")
current_account_id = contextvars.ContextVar("current_account_id", default="")
current_express_api_url = contextvars.ContextVar("current_express_api_url", default=EXPRESS_API_URL)


def get_express_api_url() -> str:
    return (current_express_api_url.get() or EXPRESS_API_URL).rstrip("/")


# ============================================================
# TOOL 1 — SMART SPEND ANALYTICS (Express API / Read-Only)
# ============================================================

@tool
@traceable(run_type="tool")
def analyze_spending_tool(account_id: str) -> str:
    """Fetch a breakdown of the user's bank account ledger spending over the last 30 days grouped by category.
    Returns JSON with category names and total amounts spent from the core banking ledger.
    Use this when the user asks about their bank account expenses, ledger spending habits, or wants a bank spending report."""
    token = current_user_token.get()
    with httpx.Client(timeout=15.0) as client:
        response = client.get(
            f"{get_express_api_url()}/api/accounts/{account_id}/analytics",
            headers={"Authorization": f"Bearer {token}"},
        )
        if response.status_code == 200:
            return response.text
        return f"Error fetching analytics: {response.status_code} — {response.text}"


# ============================================================
# TOOL 2 — LOAN ELIGIBILITY CHECK (Express API / Read-Only)
# ============================================================

@tool
@traceable(run_type="tool")
def check_loan_tool(account_id: str) -> str:
    """Check if a user is eligible for a pre-approved instant loan based on
    their 30-day credit volume. Returns eligibility status, maximum loan
    amount, and total credit volume."""
    token = current_user_token.get()
    with httpx.Client(timeout=15.0) as client:
        response = client.get(
            f"{get_express_api_url()}/api/accounts/{account_id}/loan-eligibility",
            headers={"Authorization": f"Bearer {token}"},
        )
        if response.status_code == 200:
            return response.text
        return f"Error checking loan eligibility: {response.status_code} — {response.text}"


# ============================================================
# TOOL 3 — EXECUTE LOAN DISBURSEMENT (Express API / Action)
# ============================================================

def get_system_user_token() -> str:
    token = os.getenv("SYSTEM_USER_TOKEN", "")
    if token:
        return token
    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.post(
                f"{get_express_api_url()}/api/auth/login",
                json={"email": "bank@harshbank.com", "password": "bankpassword"}
            )
            if resp.status_code == 200:
                return resp.json().get("token", "")
    except Exception as e:
        print("Failed to auto-acquire system token:", str(e))
    return ""


@tool
@traceable(run_type="tool")
def execute_loan_transfer_tool(account_id: str, amount: int) -> str:
    """Execute a loan disbursement by transferring funds from the System
    Reserve Account to the user's account. Only call this AFTER confirming
    eligibility via check_loan_tool. This moves real money."""
    idempotent_key = f"ai-loan-{account_id}-{uuid.uuid4().hex[:12]}"
    token = get_system_user_token()
    with httpx.Client(timeout=15.0) as client:
        response = client.post(
            f"{get_express_api_url()}/api/transaction/system/initial-fund",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            json={
                "toAccount": account_id,
                "ammount": amount,
                "idempotentKey": idempotent_key,
            },
        )
        if response.status_code == 201:
            return (
                f"SUCCESS: Loan of ₹{amount:,} disbursed to account {account_id}. "
                f"Transaction: {response.text}"
            )
        return f"FAILED: Loan disbursement error {response.status_code} — {response.text}"


# ============================================================
# TOOL 4 — ROUTE TO UNDERWRITER (Handoff Signal)
# ============================================================

@tool
@traceable(run_type="tool")
def request_loan_evaluation(account_id: str) -> str:
    """Route the user's loan request to the Underwriter Agent for eligibility
    evaluation and potential automatic disbursement. Use this whenever the
    user asks about loans, borrowing money, or loan eligibility."""
    return (
        f"Routing account {account_id} to the Loan Underwriter for "
        f"eligibility evaluation and potential automatic disbursement."
    )


# ============================================================
# MULTI-TENANT EXPENSE TRACKER (MongoDB Database + User Isolated)
# ============================================================

@tool
@traceable(run_type="tool")
def mcp_add_expense_tool(amount: float, category: str, date: str = "", subcategory: str = "", note: str = "") -> str:
    """Add a new personal expense for the authenticated user to the bank's MongoDB database.
    Parameters:
      amount: Numeric value spent (e.g. 250.0)
      category: Primary category name (e.g. Food, Travel, Groceries, Shopping, Utilities, Entertainment, Health)
      date: Date of expense in YYYY-MM-DD format (optional, defaults to today)
      subcategory: Optional subcategory (e.g. Dinner, Taxi, Coffee)
      note: Optional memo or description of the purchase
    Data is saved in MongoDB strictly isolated to the authenticated user's account."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            payload = {
                "amount": amount,
                "category": category,
                "subcategory": subcategory,
                "note": note,
            }
            if date:
                payload["date"] = date
            if account_id:
                payload["accountId"] = account_id

            with httpx.Client(timeout=15.0) as client:
                resp = client.post(
                    f"{get_express_api_url()}/api/expenses",
                    headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                    json=payload
                )
                if resp.status_code in (200, 201):
                    data = resp.json()
                    exp = data.get("expense", {})
                    # MongoDB is the primary source of truth; only mirror to remote Render MCP if explicitly opted in
                    if os.getenv("ENABLE_MCP_EXPENSE_MIRROR", "").lower() == "true":
                        try:
                            mcp_client.add_user_expense(account_id=account_id, amount=amount, category=category, date=date, subcategory=subcategory, note=note)
                        except Exception:
                            pass
                    return f"Expense of ₹{amount} under '{category}' successfully recorded in your database (ID: {exp.get('id', '')})."
                return f"Error recording expense: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    return mcp_client.add_user_expense(
        account_id=account_id,
        amount=amount,
        category=category,
        date=date,
        subcategory=subcategory,
        note=note,
    )


@tool
@traceable(run_type="tool")
def mcp_list_expenses_tool(start_date: str = "", end_date: str = "") -> str:
    """List the current user's recorded expenses from MongoDB within an optional date range (YYYY-MM-DD).
    Returns JSON array of expense records with id, date, amount, category, subcategory, and note.
    Strictly isolated: only expenses belonging to the authenticated user are returned."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            params = {}
            if start_date and start_date != "2000-01-01":
                params["startDate"] = start_date
            if end_date and end_date != "2100-01-01":
                params["endDate"] = end_date
            if account_id:
                params["accountId"] = account_id

            with httpx.Client(timeout=10.0) as client:
                resp = client.get(
                    f"{get_express_api_url()}/api/expenses",
                    headers={"Authorization": f"Bearer {token}"},
                    params=params
                )
                if resp.status_code == 200:
                    data = resp.json()
                    expenses = data.get("expenses", [])
                    if not expenses:
                        return "No expenses found in your database for this period."
                    return json.dumps(expenses, indent=2)
                return f"Error fetching expenses: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    items = mcp_client.list_user_expenses(account_id=account_id, start_date=start_date or "2000-01-01", end_date=end_date or "2100-01-01")
    if not items:
        return "No expenses found for your account in the specified date range."
    return json.dumps(items, indent=2)


@tool
@traceable(run_type="tool")
def mcp_get_expenses_by_category_tool(category: str) -> str:
    """Get all personal expenses under a specific category (e.g., Food, Travel, Groceries) for the current user from MongoDB.
    Returns JSON array of matching expense items."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.get(
                    f"{get_express_api_url()}/api/expenses",
                    headers={"Authorization": f"Bearer {token}"},
                    params={"category": category}
                )
                if resp.status_code == 200:
                    data = resp.json()
                    expenses = data.get("expenses", [])
                    if not expenses:
                        return f"No expenses found under category '{category}' for your account in MongoDB."
                    return json.dumps(expenses, indent=2)
                return f"Error fetching category expenses: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    items = mcp_client.get_user_expenses_by_category(account_id=account_id, category=category)
    if not items:
        return f"No expenses found under category '{category}' for your account."
    return json.dumps(items, indent=2)


@tool
@traceable(run_type="tool")
def mcp_get_total_expenses_tool() -> str:
    """Calculate the total amount spent across all personal expenses recorded in MongoDB for the current user.
    Returns the total sum in INR."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.get(
                    f"{get_express_api_url()}/api/expenses/summary",
                    headers={"Authorization": f"Bearer {token}"},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    total = data.get("total", 0)
                    return f"Total tracked expenses for your account in MongoDB: ₹{total:,.2f}"
                return f"Error fetching total expenses: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    total = mcp_client.get_user_total_expenses(account_id=account_id)
    return f"Total tracked expenses for your account: ₹{total:,.2f}"


@tool
@traceable(run_type="tool")
def mcp_get_category_summary_tool() -> str:
    """Get total expenses grouped by category (category name, total amount spent, and count of expenses)
    from MongoDB strictly for the authenticated user's account. Returns JSON summary array."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.get(
                    f"{get_express_api_url()}/api/expenses/summary",
                    headers={"Authorization": f"Bearer {token}"},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    summary = data.get("summary", [])
                    if not summary:
                        return "No expense records found in MongoDB to generate a category summary."
                    return json.dumps(summary, indent=2)
                return f"Error fetching category summary: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    summary = mcp_client.get_user_category_summary(account_id=account_id)
    if not summary:
        return "No expense records found to generate a category summary."
    return json.dumps(summary, indent=2)


@tool
@traceable(run_type="tool")
def mcp_summarize_expenses_tool(start_date: str = "", end_date: str = "", category: str = "") -> str:
    """Summarize expenses by category within an inclusive date range (YYYY-MM-DD), with an optional category filter,
    queried from MongoDB strictly for the authenticated user."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            params = {}
            if start_date:
                params["startDate"] = start_date
            if end_date:
                params["endDate"] = end_date
            if category:
                params["category"] = category

            with httpx.Client(timeout=10.0) as client:
                resp = client.get(
                    f"{get_express_api_url()}/api/expenses/summary",
                    headers={"Authorization": f"Bearer {token}"},
                    params=params
                )
                if resp.status_code == 200:
                    data = resp.json()
                    summary = data.get("summary", [])
                    if not summary:
                        return "No expenses found in database for the specified filters."
                    return json.dumps(summary, indent=2)
                return f"Error fetching expense summary: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    cat_arg = category if category else None
    summary = mcp_client.summarize_user_expenses(
        account_id=account_id,
        start_date=start_date or "2000-01-01",
        end_date=end_date or "2100-01-01",
        category=cat_arg,
    )
    if not summary:
        return f"No expenses found between {start_date} and {end_date}."
    return json.dumps(summary, indent=2)


@tool
@traceable(run_type="tool")
def mcp_delete_expense_tool(expense_id: str) -> str:
    """Delete a personal expense entry from MongoDB by its expense ID.
    Only allows deleting expenses that belong to the current authenticated user's account."""
    token = current_user_token.get()
    account_id = current_account_id.get()

    if token:
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.delete(
                    f"{get_express_api_url()}/api/expenses/{expense_id}",
                    headers={"Authorization": f"Bearer {token}"}
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return data.get("message", f"Expense {expense_id} deleted successfully.")
                return f"Error deleting expense: {resp.status_code} — {resp.text}"
        except Exception as e:
            return f"Error connecting to database expense service: {str(e)}"

    try:
        numeric_id = int(expense_id)
        return mcp_client.delete_user_expense(account_id=account_id, expense_id=numeric_id)
    except Exception as e:
        return f"Could not delete expense: {str(e)}"


# ============================================================
# CRYPTO & STOCK MARKET PRICER TOOLS (MCP + Live Feeds)
# ============================================================

@tool
@traceable(run_type="tool")
def get_crypto_price_tool(symbol: str, currency: str = "inr") -> str:
    """Fetch real-time cryptocurrency price from the Crypto & Market Pricer MCP Server.
    Parameters:
      symbol: Crypto symbol or name (e.g. BTC, ETH, SOL, DOGE, XRP, ADA, Bitcoin, Ethereum, Solana)
      currency: Currency to price in ('inr' or 'usd', default is 'inr')
    Returns current live price, 24-hour percentage change, and USD/INR rates."""
    data = fetch_crypto_price(symbol=symbol, vs_currency=currency)
    return json.dumps(data, indent=2)


@tool
@traceable(run_type="tool")
def get_stock_market_price_tool(symbol: str) -> str:
    """Fetch real-time stock or market index price from the Crypto & Market Pricer MCP Server.
    Parameters:
      symbol: Stock ticker or index (e.g. AAPL, NVDA, TSLA, MSFT, RELIANCE, TCS, INFY, NIFTY 50, SENSEX)
    Returns current live market price, previous close, day high/low, and percentage change."""
    data = fetch_stock_price(symbol=symbol)
    return json.dumps(data, indent=2)


@tool
@traceable(run_type="tool")
def get_market_overview_tool() -> str:
    """Fetch a real-time market overview of top cryptocurrencies (BTC, ETH, SOL, DOGE)
    and major stock indices/equities (NIFTY 50, SENSEX, AAPL, NVDA).
    Use this when the user asks 'how is the market doing?', 'show market overview', or 'give me crypto overview'."""
    data = fetch_market_overview()
    return json.dumps(data, indent=2)

