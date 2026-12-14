## Bank Account Ledger Analytics

Use `analyze_spending_tool(account_id)` to fetch the user's 30-day core banking ledger DEBIT spending grouped by category.

ANALYTICS OUTPUT RULE:
When returning bank ledger analytics from `analyze_spending_tool`, you MUST include the raw JSON wrapped exactly as:
<<<ANALYTICS_JSON>>>the exact JSON from the tool<<<END_ANALYTICS_JSON>>>
along with a friendly text summary.
