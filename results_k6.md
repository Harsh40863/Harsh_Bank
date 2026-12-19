# k6 Load Test Results — Full Concurrency Suite

## Run Metadata

| Field | Value |
| :--- | :--- |
| **Script** | [`tests/load/full_concurrency_suite.k6.js`](tests/load/full_concurrency_suite.k6.js) |
| **Run ID** | `1797662417378_9367` |
| **Timestamp** | `2026-12-19T12:11:24+05:30` |
| **Total Duration** | `1m06.3s` (`7,586` HTTP requests, `7,557` iterations) |
| **Target URL** | `http://localhost:3000` |
| **Server Mode** | `NODE_ENV=test node server.js` (bypasses IP rate limiters) |
| **Database** | Local MongoDB replica set `rs0` (`127.0.0.1:27017`) |
| **Redis** | Not configured in `.env` (locks/cache skipped gracefully) |
| **Email Alerts** | Disabled / offline simulated mode |

---

## Scenario Summary

| Scenario | Profile | Duration | Requests | Key Outcome |
| :--- | :--- | ---: | ---: | :--- |
| **`sustained_contention`** | Ramping VUs: `5 → 10 (10s) → 30 (10s) → hold 30 (20s) → 0 (5s)` on 2 contended accounts (A↔B, ₹10 each) | `45s` | `7,477` | `7,476` × `201`, `1` error (`0.01%`), total conserved (`200,000 → 200,000`) |
| **`overdraft_race`** | `50` VUs × `1` iter simultaneously debiting `₹100` from `₹1,000` balance | `0.3s` | `50` | **`10` × `201`**, **`40` × `400 Insufficient balance`**, **`0` × `5xx`**, final balance `0` |
| **`idempotency_replay`** | `30` VUs × `1` iter simultaneously sending the **same `idempotencyKey`** (`₹250`) | `0.5s` | `30` | **`1` × `201`**, **`29` × `200`**, **`0` × `5xx`**, debited exactly once |

---

## Thresholds

| Threshold | Target | Actual | Status |
| :--- | :--- | :--- | :--- |
| `http_req_failed{scenario:sustained_contention}` | `rate<0.01` | **`0.01%`** (`1 / 7,477`) | PASS |
| `http_req_failed{scenario:overdraft_race}` | `rate==0` | **`0.00%`** (`0 / 50`) | PASS |
| `http_req_failed{scenario:idempotency_replay}` | `rate==0` | **`0.00%`** (`0 / 30`) | PASS |
| `overdraft_tx_201` | `count==10` | **`10`** | PASS |
| `overdraft_tx_400_insufficient` | `count==40` | **`40`** | PASS |
| `overdraft_tx_5xx_or_other` | `count==0` | **`0`** | PASS |
| `replay_tx_201` | `count==1` | **`1`** | PASS |
| `replay_tx_200` | `count==29` | **`29`** | PASS |
| `replay_tx_5xx_or_other` | `count==0` | **`0`** | PASS |
| `checks` | `rate==1.00` | **`99.98%`** (`15,040 / 15,042`) | CROSSED (1 failed request in `sustained_contention` failed both `status is 201` and `tx completed` checks) |

---

## Latency & Throughput

| Metric | avg | min | med (p50) | p(90) | p(95) | max |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`sustained_tx_duration_ms`** | `75.76ms` | `5.21ms` | `16.88ms` | `190.38ms` | **`321.83ms`** | `3.39s` |
| `http_req_duration` (all scenarios) | `77.34ms` | `1.76ms` | `17.07ms` | `194.31ms` | `329.4ms` | `3.39s` |
| `iteration_duration` | `127.6ms` | `51.11ms` | `67.94ms` | `244.49ms` | `378.08ms` | `3.44s` |

- **Total HTTP Requests:** `7,586` (`114.34 req/s`)
- **Sustained Transfers Committed:** `7,476` (`112.68 tx/s`)
- **Data Received / Sent:** `4.5 MB` (`68 kB/s`) / `3.7 MB` (`56 kB/s`)

---

## Balance Conservation & MongoDB Verification

**k6 Teardown Output:**
```text
[Run ID] 1797662417378_9367
[Replay Key] k6-replay-1797662417378_9367
[Sustained Conservation] A: 100000 -> 103140 | B: 100000 -> 96860 | Total: 200000 -> 200000
[Overdraft Check] Sender: 1000 -> 0 | Receiver: 0 -> 1000 | Total: 1000 -> 1000
[Idempotency Check] Sender: 10000 -> 9750 | Receiver: 0 -> 250 | Total: 10000 -> 10000
```

**Direct MongoDB Check (`mongosh`):**
- `transactions` count for `k6-replay-1797662417378_9367`: **`1`**
- `legders` count for that replay transaction: **`2`** (`CREDIT`, `DEBIT`)
- `transactions` count for `k6-overdraft-1797662417378_9367-*`: **`10`**
- `transactions` count for `k6-sustained-1797662417378_9367-*`: **`7,476`** (matches committed HTTP `201` count exactly)

---

## Environment Caveats (for Interviews)

- **Rate limiting:** [`src/middleware/rateLimit.middleware.js`](src/middleware/rateLimit.middleware.js) enforces `20 req / 15 min` on `/api/auth/*`, `20 req / min` on transfers, and `15 req / min` on AI chat in production; it skips only when `NODE_ENV=test` so the load test isn't blocked by HTTP `429` responses.
- **No Redis / No real SMTP:** Redis locking/caching and Gmail OAuth email delivery were unconfigured during this run, so latencies reflect Express + MongoDB replica set transactions directly (and idempotency replay relied purely on MongoDB's unique index + `11000` handler).
- **Single failed request in `sustained_contention` (`1 / 7,477`, `0.01%`):** 1 contended transfer failed while money conservation stayed exact (`200,000 -> 200,000`) and MongoDB committed exactly `7,476` records matching the `7,476` HTTP `201` responses.
