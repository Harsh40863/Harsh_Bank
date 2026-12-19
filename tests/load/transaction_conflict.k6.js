import http from "k6/http";
import { check } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";
const TRANSFER_AMOUNT = Number(__ENV.TRANSFER_AMOUNT || 10);

export const options = {
  scenarios: {
    concurrent_transfers: {
      executor: "per-vu-iterations",
      vus: 30,
      iterations: 5, // 30 VUs * 5 = 150 concurrent A<->B transfers
      maxDuration: "2m",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate==1.00"],
    http_req_duration: ["p(95)<1000"],
  },
};

function jsonHeaders(token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function registerAndCreateAccount(label, runId) {
  const email = `k6_${label}_${runId}@example.com`;
  const password = "password123";

  const regRes = http.post(
    `${BASE_URL}/api/auth/register`,
    JSON.stringify({ email, password, name: `K6 ${label}` }),
    { headers: jsonHeaders(), tags: { name: "setup_register" } }
  );
  if (regRes.status !== 201) {
    throw new Error(`Register ${label} failed (${regRes.status}): ${regRes.body}`);
  }
  const token = regRes.json("token");

  const accRes = http.post(`${BASE_URL}/api/accounts`, JSON.stringify({}), {
    headers: jsonHeaders(token),
    tags: { name: "setup_create_account" },
  });
  if (accRes.status !== 201) {
    throw new Error(`Create account ${label} failed (${accRes.status}): ${accRes.body}`);
  }
  const accountId = accRes.json("account._id");

  return { token, accountId };
}

function fundAccount(bankToken, toAccount, ammount, key) {
  const res = http.post(
    `${BASE_URL}/api/transaction/system/initial-fund`,
    JSON.stringify({ toAccount, ammount, idempotentKey: key }),
    { headers: jsonHeaders(bankToken), tags: { name: "setup_initial_fund" } }
  );
  if (res.status !== 201) {
    throw new Error(`Initial fund failed (${res.status}): ${res.body}`);
  }
}

function getBalance(token, accountId, tag = "get_balance") {
  const res = http.get(`${BASE_URL}/api/accounts/${accountId}/balance`, {
    headers: jsonHeaders(token),
    tags: { name: tag },
  });
  if (res.status !== 200) {
    throw new Error(`Get balance failed (${res.status}): ${res.body}`);
  }
  return Number(res.json("balance"));
}

export function setup() {
  const runId = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  const bankLogin = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ email: "bank@harshbank.com", password: "bankpassword" }),
    { headers: jsonHeaders(), tags: { name: "setup_bank_login" } }
  );
  if (bankLogin.status !== 200) {
    throw new Error(`Bank login failed (${bankLogin.status}): ${bankLogin.body}`);
  }
  const bankToken = bankLogin.json("token");

  const userA = registerAndCreateAccount("usera", runId);
  const userB = registerAndCreateAccount("userb", runId);

  fundAccount(bankToken, userA.accountId, 100000, `seed-a-${runId}`);
  fundAccount(bankToken, userB.accountId, 100000, `seed-b-${runId}`);

  const initialA = getBalance(userA.token, userA.accountId, "setup_balance");
  const initialB = getBalance(userB.token, userB.accountId, "setup_balance");

  return {
    userA,
    userB,
    initialA,
    initialB,
    totalBefore: initialA + initialB,
  };
}

export default function (data) {
  // 15 VUs send A -> B and 15 VUs send B -> A concurrently
  const sendAtoB = __VU % 2 === 0;
  const sender = sendAtoB ? data.userA : data.userB;
  const receiver = sendAtoB ? data.userB : data.userA;

  const idempotencyKey = `k6-${__VU}-${__ITER}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const res = http.post(
    `${BASE_URL}/api/transaction`,
    JSON.stringify({
      fromAccount: sender.accountId,
      toAccount: receiver.accountId,
      ammount: TRANSFER_AMOUNT,
      idempotencyKey,
    }),
    {
      headers: jsonHeaders(sender.token),
      tags: { name: "post_transaction" },
    }
  );

  check(res, {
    "status is 201": (r) => r.status === 201,
    "transaction completed": (r) => r.json("transaction.status") === "completed",
  });
}

export function teardown(data) {
  const finalA = getBalance(data.userA.token, data.userA.accountId, "teardown_balance");
  const finalB = getBalance(data.userB.token, data.userB.accountId, "teardown_balance");
  const totalAfter = finalA + finalB;

  console.log(
    `[Conservation Check] A: ${data.initialA} -> ${finalA} | B: ${data.initialB} -> ${finalB} | Total: ${data.totalBefore} -> ${totalAfter}`
  );

  check(
    { finalA, finalB, totalAfter },
    {
      "total money conserved (no conflict)": (s) => s.totalAfter === data.totalBefore,
      "both balances non-negative": (s) => s.finalA >= 0 && s.finalB >= 0,
    }
  );
}
