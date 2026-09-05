"""
Remote MCP Client for Harsh Bank AI Service
============================================
Communicates with the remote ExpenseTracker MCP Server deployed on Render:
https://mcp-remote-server-rgq5.onrender.com/mcp

Key Features:
- Structured server variable & config dictionary with `url` and `uv_path`
- MCP Streamable HTTP JSON-RPC 2.0 protocol support
- Dynamic session management with `mcp-session-id` header
- Resilient timeouts and automatic retries for Render cold-starts
- STRICT MULTI-TENANT ISOLATION:
  * Encapsulates account ID tags inside expense metadata
  * Filters all expense queries strictly by the authenticated user's account ID
  * Computes isolated user totals, breakdowns, and summaries
  * Enforces ownership authorization before permitting deletions
"""

import os
import json
import httpx
from datetime import datetime
from typing import Dict, Any, List, Optional, Tuple

# ============================================================
# MCP SERVER CONFIGURATION
# ============================================================

# Environment configurations
UV_PATH = os.getenv("UV_PATH", "/Users/harshvaishnav/.local/bin/uv")
MCP_SERVER_URL = os.getenv(
    "MCP_SERVER_URL",
    "https://mcp-remote-server-rgq5.onrender.com/mcp"
)
CRYPTO_MCP_SERVER_URL = os.getenv(
    "CRYPTO_MCP_SERVER_URL",
    "https://crypto-market-mcp.onrender.com/mcp"
)

# Standard MCP server configuration dictionary
MCP_SERVERS: Dict[str, Dict[str, Any]] = {
    # 1. Personal Expense Tracker MCP Server
    "expense_tracker": {
        "url": MCP_SERVER_URL,
        "uv_path": UV_PATH,
        "transport": "streamable_http",
        "command": UV_PATH,
        "args": ["run", "mcp-server-expense-tracker"],
    },
    # 2. Crypto and Stock Market Pricers MCP Server
    "crypto_market_prices": {
        "url": CRYPTO_MCP_SERVER_URL,
        "uv_path": UV_PATH,
        "transport": "streamable_http",
        "command": UV_PATH,
        "args": ["run", "mcp-server-crypto-prices"],
    },
}

# Active default server variable
server = MCP_SERVERS["expense_tracker"]
crypto_server = MCP_SERVERS["crypto_market_prices"]


# ============================================================
# REMOTE MCP CLIENT CLASS
# ============================================================

class RemoteMCPClient:
    """Client for interacting with the remote ExpenseTracker MCP Server."""

    def __init__(
        self,
        server_config: Optional[Dict[str, Any]] = None,
        base_url: Optional[str] = None,
        uv_path: Optional[str] = None,
        timeout: float = 30.0,
    ):
        self.config = server_config or server
        self.uv_path = uv_path or self.config.get("uv_path", UV_PATH)
        self.base_url = base_url or self.config.get("url", MCP_SERVER_URL)

        # Ensure URL points to /mcp endpoint
        if not self.base_url.endswith("/mcp"):
            self.base_url = self.base_url.rstrip("/") + "/mcp"

        self.timeout = timeout
        self.session_id: Optional[str] = None
        self._request_id = 0

    def _next_id(self) -> int:
        self._request_id += 1
        return self._request_id

    def _make_rpc_request(self, method: str, params: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
        """
        Send a JSON-RPC 2.0 request over HTTP to the MCP endpoint.
        Handles both SSE `data:` line streaming responses and standard JSON responses.
        """
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": method,
            "params": params,
        }

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "HarshBank-MCPClient/1.0",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id

        # Retry once for Render spin-up / transient disconnects
        last_error = None
        for attempt in range(2):
            try:
                with httpx.Client(timeout=self.timeout) as client:
                    response = client.post(self.base_url, json=payload, headers=headers)

                    # Update session ID if returned in response header
                    new_session = response.headers.get("mcp-session-id")
                    if new_session:
                        self.session_id = new_session

                    if response.status_code == 200:
                        content_type = response.headers.get("content-type", "")
                        body = response.text

                        # If SSE response format (starts with `data:` or contains `data: {`):
                        if "text/event-stream" in content_type or "data:" in body:
                            for line in body.splitlines():
                                line_str = line.strip()
                                if line_str.startswith("data:"):
                                    json_str = line_str[5:].strip()
                                    if json_str:
                                        data = json.loads(json_str)
                                        return data, None
                        else:
                            data = response.json()
                            return data, None
                    else:
                        last_error = f"MCP server error HTTP {response.status_code}: {response.text}"
            except Exception as e:
                last_error = f"MCP connection error: {str(e)}"

        return None, last_error

    def initialize(self) -> bool:
        """Initialize connection with the MCP server and establish session."""
        params = {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "HarshBankAI", "version": "1.0.0"},
        }
        data, err = self._make_rpc_request("initialize", params)
        if data and "result" in data:
            return True
        return False

    def call_raw_tool(self, tool_name: str, arguments: Dict[str, Any]) -> Tuple[Optional[Any], Optional[str]]:
        """Call a remote tool on the MCP server directly."""
        if not self.session_id:
            self.initialize()

        params = {
            "name": tool_name,
            "arguments": arguments,
        }
        data, err = self._make_rpc_request("tools/call", params)
        if err:
            return None, err

        if data and "result" in data:
            result = data["result"]
            # FastMCP may structure response in `structuredContent` or `content`
            if "structuredContent" in result and "result" in result["structuredContent"]:
                return result["structuredContent"]["result"], None
            if "content" in result and len(result["content"]) > 0:
                text_val = result["content"][0].get("text", "")
                try:
                    return json.loads(text_val), None
                except Exception:
                    return text_val, None
            return result, None

        if data and "error" in data:
            return None, f"MCP Error {data['error'].get('code')}: {data['error'].get('message')}"

        return None, "Unknown MCP error"

    # ============================================================
    # MULTI-TENANT ISOLATED EXPENSE TRACKER METHODS
    # ============================================================

    @staticmethod
    def _account_tag(account_id: str) -> str:
        return f"acc_{account_id.strip()}"

    @staticmethod
    def _is_user_expense(item: Dict[str, Any], account_id: str) -> bool:
        tag = RemoteMCPClient._account_tag(account_id)
        subcat = str(item.get("subcategory", ""))
        note = str(item.get("note", ""))
        category = str(item.get("category", ""))
        return tag in subcat or f"[acc:{account_id}]" in note or tag in note or tag in category

    @staticmethod
    def _clean_expense_item(item: Dict[str, Any], account_id: str) -> Dict[str, Any]:
        """Strip internal account tags for presentation to the LLM/user."""
        cleaned = dict(item)
        tag = RemoteMCPClient._account_tag(account_id)
        subcat = cleaned.get("subcategory", "")
        if subcat:
            cleaned["subcategory"] = subcat.replace(f"|{tag}", "").replace(tag, "").strip()
        note = cleaned.get("note", "")
        if note:
            cleaned["note"] = note.replace(f" [acc:{account_id}]", "").replace(f"[acc:{account_id}]", "").strip()
        return cleaned

    def add_user_expense(
        self,
        account_id: str,
        amount: float,
        category: str,
        date: str = "",
        subcategory: str = "",
        note: str = ""
    ) -> str:
        """Add an expense tagged with the user's account_id for complete data isolation."""
        if not date:
            date = datetime.now().strftime("%Y-%m-%d")

        tag = self._account_tag(account_id)
        tagged_subcat = f"{subcategory}|{tag}" if subcategory else tag
        tagged_note = f"{note} [acc:{account_id}]" if note else f"[acc:{account_id}]"

        args = {
            "amount": float(amount),
            "category": category,
            "date": date,
            "subcategory": tagged_subcat,
            "note": tagged_note,
        }
        res, err = self.call_raw_tool("add_expense", args)
        if err:
            return f"Failed to record expense: {err}"
        return f"Expense of ₹{amount:,.2f} recorded under '{category}' for date {date}."

    def list_user_expenses(
        self,
        account_id: str,
        start_date: str = "2000-01-01",
        end_date: str = "2100-01-01"
    ) -> List[Dict[str, Any]]:
        """Fetch and return only the expenses belonging to this user's account_id."""
        args = {"start_date": start_date, "end_date": end_date}
        res, err = self.call_raw_tool("list_expenses", args)
        if err or not isinstance(res, list):
            return []

        user_items = [
            self._clean_expense_item(item, account_id)
            for item in res
            if isinstance(item, dict) and self._is_user_expense(item, account_id)
        ]
        return user_items

    def get_user_expenses_by_category(self, account_id: str, category: str) -> List[Dict[str, Any]]:
        """Get all expenses in a given category for this user."""
        all_user_expenses = self.list_user_expenses(account_id)
        cat_lower = category.strip().lower()
        return [
            item for item in all_user_expenses
            if str(item.get("category", "")).strip().lower() == cat_lower
        ]

    def get_user_total_expenses(self, account_id: str) -> float:
        """Calculate total amount spent by this specific user across all their expenses."""
        user_expenses = self.list_user_expenses(account_id)
        total = sum(float(item.get("amount", 0)) for item in user_expenses)
        return round(total, 2)

    def get_user_category_summary(self, account_id: str) -> List[Dict[str, Any]]:
        """Get total expenses grouped by category strictly for this user."""
        user_expenses = self.list_user_expenses(account_id)
        summary: Dict[str, Dict[str, Any]] = {}
        for item in user_expenses:
            cat = item.get("category", "General")
            amt = float(item.get("amount", 0))
            if cat not in summary:
                summary[cat] = {"category": cat, "total_amount": 0.0, "number_of_expenses": 0}
            summary[cat]["total_amount"] += amt
            summary[cat]["number_of_expenses"] += 1

        for cat_info in summary.values():
            cat_info["total_amount"] = round(cat_info["total_amount"], 2)

        return list(summary.values())

    def summarize_user_expenses(
        self,
        account_id: str,
        start_date: str,
        end_date: str,
        category: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Summarize user's expenses by category within an inclusive date range."""
        user_expenses = self.list_user_expenses(account_id, start_date=start_date, end_date=end_date)
        if category:
            cat_lower = category.strip().lower()
            user_expenses = [
                item for item in user_expenses
                if str(item.get("category", "")).strip().lower() == cat_lower
            ]

        summary: Dict[str, Dict[str, Any]] = {}
        for item in user_expenses:
            cat = item.get("category", "General")
            amt = float(item.get("amount", 0))
            if cat not in summary:
                summary[cat] = {"category": cat, "total_amount": 0.0, "number_of_expenses": 0}
            summary[cat]["total_amount"] += amt
            summary[cat]["number_of_expenses"] += 1

        for cat_info in summary.values():
            cat_info["total_amount"] = round(cat_info["total_amount"], 2)

        return list(summary.values())

    def delete_user_expense(self, account_id: str, expense_id: int) -> str:
        """
        Delete an expense after verifying it belongs to the current user's account.
        Prevents users from deleting other users' expenses.
        """
        user_expenses = self.list_user_expenses(account_id)
        matching = [item for item in user_expenses if item.get("id") == expense_id]
        if not matching:
            return f"Error: Expense ID {expense_id} not found in your account or you do not have permission to delete it."

        res, err = self.call_raw_tool("delete_expense", {"expense_id": int(expense_id)})
        if err:
            return f"Failed to delete expense {expense_id}: {err}"
        return f"Expense #{expense_id} was successfully deleted from your expense records."


# ============================================================
# CRYPTO & MARKET PRICER METHODS (MCP + Live Feeds)
# ============================================================

CRYPTO_SYMBOL_MAP = {
    "btc": "bitcoin",
    "bitcoin": "bitcoin",
    "eth": "ethereum",
    "ethereum": "ethereum",
    "sol": "solana",
    "solana": "solana",
    "doge": "dogecoin",
    "dogecoin": "dogecoin",
    "xrp": "ripple",
    "ripple": "ripple",
    "ada": "cardano",
    "cardano": "cardano",
    "bnb": "binancecoin",
    "binance": "binancecoin",
    "usdt": "tether",
    "tether": "tether",
}

STOCK_SYMBOL_MAP = {
    "nifty": "^NSEI",
    "nifty50": "^NSEI",
    "nifty 50": "^NSEI",
    "sensex": "^BSESN",
    "bse sensex": "^BSESN",
    "reliance": "RELIANCE.NS",
    "tcs": "TCS.NS",
    "infy": "INFY.NS",
    "infosys": "INFY.NS",
    "hdfc": "HDFCBANK.NS",
    "hdfcbank": "HDFCBANK.NS",
    "icici": "ICICIBANK.NS",
    "sbi": "SBIN.NS",
    "tata": "TATAMOTORS.NS",
    "tatamotors": "TATAMOTORS.NS",
}


def fetch_crypto_price(symbol: str, vs_currency: str = "inr") -> Dict[str, Any]:
    """
    Fetch real-time crypto price from the crypto_market_prices MCP server
    with resilient live market fallback.
    """
    sym_lower = symbol.strip().lower()
    coin_id = CRYPTO_SYMBOL_MAP.get(sym_lower, sym_lower)
    vs_curr = vs_currency.strip().lower()

    # 1. Try MCP Server tools/call
    try:
        crypto_cli = get_mcp_client("crypto_market_prices")
        res, err = crypto_cli.call_raw_tool("get_crypto_price", {"symbol": coin_id, "currency": vs_curr})
        if not err and res:
            return {"status": "ok", "source": "mcp_server", "data": res}
    except Exception:
        pass

    # 2. Live API resolution
    try:
        url = f"https://api.coingecko.com/api/v3/simple/price?ids={coin_id}&vs_currencies=usd,inr&include_24hr_change=true"
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(url, headers={"User-Agent": "HarshBankAI/1.0"})
            if resp.status_code == 200:
                data = resp.json()
                if coin_id in data:
                    cdata = data[coin_id]
                    inr_price = cdata.get("inr", 0)
                    usd_price = cdata.get("usd", 0)
                    change_24h = cdata.get("inr_24h_change") or cdata.get("usd_24h_change") or 0.0
                    return {
                        "status": "ok",
                        "symbol": symbol.upper(),
                        "coin": coin_id.capitalize(),
                        "price_inr": f"₹{inr_price:,.2f}" if inr_price < 100 else f"₹{inr_price:,.0f}",
                        "price_usd": f"${usd_price:,.2f}",
                        "change_24h_percent": f"{change_24h:+.2f}%",
                    }
    except Exception as e:
        return {"status": "error", "message": f"Failed to fetch crypto price for {symbol}: {str(e)}"}

    return {"status": "error", "message": f"Could not find crypto price for '{symbol}'"}


def fetch_stock_price(symbol: str) -> Dict[str, Any]:
    """
    Fetch real-time stock/index price from the crypto_market_prices MCP server
    with resilient live market fallback.
    """
    sym_clean = symbol.strip()
    sym_lower = sym_clean.lower()
    ticker = STOCK_SYMBOL_MAP.get(sym_lower, sym_clean.upper())

    # 1. Try MCP Server tools/call
    try:
        crypto_cli = get_mcp_client("crypto_market_prices")
        res, err = crypto_cli.call_raw_tool("get_stock_price", {"symbol": ticker})
        if not err and res:
            return {"status": "ok", "source": "mcp_server", "data": res}
    except Exception:
        pass

    # 2. Live API resolution via Yahoo Finance
    try:
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?interval=1d"
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(url, headers={"User-Agent": "Mozilla/5.0"})
            if resp.status_code == 200:
                data = resp.json()
                chart = data.get("chart", {}).get("result", [])
                if chart:
                    meta = chart[0].get("meta", {})
                    price = meta.get("regularMarketPrice", 0)
                    prev_close = meta.get("previousClose") or meta.get("chartPreviousClose", price)
                    currency = meta.get("currency", "USD")
                    curr_sym = "₹" if currency == "INR" else "$"
                    change = price - prev_close if prev_close else 0
                    change_pct = ((price - prev_close) / prev_close * 100) if prev_close else 0
                    return {
                        "status": "ok",
                        "symbol": ticker,
                        "currency": currency,
                        "current_price": f"{curr_sym}{price:,.2f}",
                        "previous_close": f"{curr_sym}{prev_close:,.2f}",
                        "change": f"{curr_sym}{change:+,.2f}",
                        "change_percent": f"{change_pct:+.2f}%",
                        "day_high": f"{curr_sym}{meta.get('regularMarketDayHigh', price):,.2f}",
                        "day_low": f"{curr_sym}{meta.get('regularMarketDayLow', price):,.2f}",
                    }
    except Exception as e:
        return {"status": "error", "message": f"Failed to fetch stock price for {symbol}: {str(e)}"}

    return {"status": "error", "message": f"Could not find stock price for '{symbol}'"}


def fetch_market_overview() -> Dict[str, Any]:
    """Fetch a high-level overview of top cryptocurrencies and major stock indices."""
    overview: Dict[str, Any] = {"cryptos": [], "indices": []}

    # Top Cryptos
    for coin in ["BTC", "ETH", "SOL", "DOGE"]:
        cp = fetch_crypto_price(coin)
        if cp.get("status") == "ok":
            overview["cryptos"].append({
                "coin": coin,
                "inr": cp.get("price_inr"),
                "usd": cp.get("price_usd"),
                "24h_change": cp.get("change_24h_percent"),
            })

    # Major Indices / Equities
    for idx_sym in ["NIFTY 50", "SENSEX", "AAPL", "NVDA"]:
        sp = fetch_stock_price(idx_sym)
        if sp.get("status") == "ok":
            overview["indices"].append({
                "symbol": sp.get("symbol"),
                "price": sp.get("current_price"),
                "change": sp.get("change_percent"),
            })

    return overview


# ============================================================
# CLIENT REGISTRY & SINGLETON HELPERS
# ============================================================

_clients: Dict[str, RemoteMCPClient] = {}


def get_mcp_client(server_name: str = "expense_tracker") -> RemoteMCPClient:
    """Get or create an MCP client instance for any configured server name in MCP_SERVERS."""
    if server_name not in MCP_SERVERS:
        raise ValueError(
            f"Server '{server_name}' not found in MCP_SERVERS. "
            f"Configured servers: {list(MCP_SERVERS.keys())}"
        )
    if server_name not in _clients:
        _clients[server_name] = RemoteMCPClient(server_config=MCP_SERVERS[server_name])
    return _clients[server_name]


# Global singleton instances for configured servers
mcp_client = get_mcp_client("expense_tracker")
crypto_market_client = get_mcp_client("crypto_market_prices")
