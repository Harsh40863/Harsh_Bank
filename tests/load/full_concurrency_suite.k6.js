import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";
const TRANSFER_AMOUNT = Number(__ENV.TRANSFER_AMOUNT || 10);
const OVERDRAFT_AMOUNT = 100;
const OVERDRAFT_SEED = 1000;
const REPLAY_AMOUNT = 250;
const REPLAY_SEED = 10000;

// Custom metrics per scenario
const sustainedOk = new Counter("sustained_tx_201");
const sustainedErr = new Counter("sustained_tx_errors");
const sustainedDuration = new Trend("sustained_tx_duration_ms", true);

const overdraftOk = new Counter("overdraft_tx_201");
const overdraftRejected = new Counter("overdraft_tx_400_insufficient");
const overdraftServerErr = new Counter("overdraft_tx_5xx_or_other");

const replayCreated = new Counter("replay_tx_201");
const replayReturned = new Counter("replay_tx_200");
const replayServerErr = new Counter("replay_tx_5xx_or_other");

const expected201 = http.expectedStatuses(201);
const expected201or400 = http.expectedStatuses(201, 400);
const expected200or201 = http.expectedStatuses(200, 201);

export const options = {
  scenarios: {
    sustained_contention: {
      executor: "ramping-vus",
      exec: "sustainedContention",
      startVUs: 5,
      stages: [
        { duration: "10s", target: 10 },
        { duration: "10s", target: 30 },
        { duration: "20s", target: 30 },
        { duration: "5s", target: 0 },
      ],
      gracefulRampDown: "5s",
    },
    overdraft_race: {
      executor: "per-vu-iterations",
      exec: "overdraftRace",
      startTime: "52s",
      vus: 50,
      iterations: 1,
      maxDuration: "30s",
    },
    idempotency_replay: {
      executor: "per-vu-iterations",
      exec: "idempotencyReplay",
      startTime: "65s",
      vus: 30,
      iterations: 1,
      maxDuration: "30s",
    },
  },
  thresholds: {
    "http_req_failed{scenario:sustained_contention}": ["rate<0.01"],
    "http_req_failed{scenario:overdraft_race}": ["rate==0"],
    "http_req_failed{scenario:idempotency_replay}": ["rate==0"],
    overdraft_tx_201: ["count==10"],
    overdraft_tx_400_insufficient: ["count==40"],
    overdraft_tx_5xx_or_other: ["count==0"],
    replay_tx_201: ["count==1"],
    replay_tx_200: ["count==29"],
    replay_tx_5xx_or_other: ["count==0"],
    checks: ["rate==1.00"],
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

  // 1. Sustained contention pair (A <-> B)
  const contendA = registerAndCreateAccount("contenda", runId);
  const contendB = registerAndCreateAccount("contendb", runId);
  fundAccount(bankToken, contendA.accountId, 100000, `seed-ca-${runId}`);
  fundAccount(bankToken, contendB.accountId, 100000, `seed-cb-${runId}`);

  // 2. Overdraft race pair (1,000 balance, 50 VUs x 100)
  const overdraftSender = registerAndCreateAccount("odsend", runId);
  const overdraftReceiver = registerAndCreateAccount("odrecv", runId);
  fundAccount(bankToken, overdraftSender.accountId, OVERDRAFT_SEED, `seed-od-${runId}`);

  // 3. Idempotency replay pair (30 VUs share 1 key for 250)
  const replaySender = registerAndCreateAccount("rpsend", runId);
  const replayReceiver = registerAndCreateAccount("rprecv", runId);
  fundAccount(bankToken, replaySender.accountId, REPLAY_SEED, `seed-rp-${runId}`);

  const replayKey = `k6-replay-${runId}`;

  return {
    runId,
    replayKey,
    contendA,
    contendB,
    contendInitialA: getBalance(contendA.token, contendA.accountId, "setup_balance"),
    contendInitialB: getBalance(contendB.token, contendB.accountId, "setup_balance"),
    overdraftSender,
    overdraftReceiver,
    overdraftInitialSender: getBalance(overdraftSender.token, overdraftSender.accountId, "setup_balance"),
    overdraftInitialReceiver: getBalance(overdraftReceiver.token, overdraftReceiver.accountId, "setup_balance"),
    replaySender,
    replayReceiver,
    replayInitialSender: getBalance(replaySender.token, replaySender.accountId, "setup_balance"),
    replayInitialReceiver: getBalance(replayReceiver.token, replayReceiver.accountId, "setup_balance"),
  };
}

export function sustainedContention(data) {
  const sendAtoB = __VU % 2 === 0;
  const sender = sendAtoB ? data.contendA : data.contendB;
  const receiver = sendAtoB ? data.contendB : data.contendA;
  const idempotencyKey = `k6-sustained-${data.runId}-${__VU}-${__ITER}`;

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
      tags: { name: "sustained_transfer" },
      responseCallback: expected201,
    }
  );

  sustainedDuration.add(res.timings.duration);
  if (res.status === 201) {
    sustainedOk.add(1);
  } else {
    sustainedErr.add(1);
  }

  check(res, {
    "sustained: status is 201": (r) => r.status === 201,
    "sustained: tx completed": (r) => r.json("transaction.status") === "completed",
  });

  // Brief pacing so sustained run reflects realistic multi-second load rather than tight-loop starvation
  sleep(0.05);
}

export function overdraftRace(data) {
  const idempotencyKey = `k6-overdraft-${data.runId}-${__VU}`;

  const res = http.post(
    `${BASE_URL}/api/transaction`,
    JSON.stringify({
      fromAccount: data.overdraftSender.accountId,
      toAccount: data.overdraftReceiver.accountId,
      ammount: OVERDRAFT_AMOUNT,
      idempotencyKey,
    }),
    {
      headers: jsonHeaders(data.overdraftSender.token),
      tags: { name: "overdraft_transfer" },
      responseCallback: expected201or400,
    }
  );

  const isInsufficient =
    res.status === 400 && String(res.body || "").includes("Insufficient balance");

  if (res.status === 201) {
    overdraftOk.add(1);
  } else if (isInsufficient) {
    overdraftRejected.add(1);
  } else {
    overdraftServerErr.add(1);
  }

  check(res, {
    "overdraft: status is 201 or 400 insufficient": (r) =>
      r.status === 201 || (r.status === 400 && String(r.body || "").includes("Insufficient balance")),
  });
}

export function idempotencyReplay(data) {
  const res = http.post(
    `${BASE_URL}/api/transaction`,
    JSON.stringify({
      fromAccount: data.replaySender.accountId,
      toAccount: data.replayReceiver.accountId,
      ammount: REPLAY_AMOUNT,
      idempotencyKey: data.replayKey,
    }),
    {
      headers: jsonHeaders(data.replaySender.token),
      tags: { name: "replay_transfer" },
      responseCallback: expected200or201,
    }
  );

  if (res.status === 201) {
    replayCreated.add(1);
  } else if (res.status === 200) {
    replayReturned.add(1);
  } else {
    replayServerErr.add(1);
  }

  check(res, {
    "replay: status is 201 or 200": (r) => r.status === 201 || r.status === 200,
  });
}

export function teardown(data) {
  const finalCA = getBalance(data.contendA.token, data.contendA.accountId, "teardown_balance");
  const finalCB = getBalance(data.contendB.token, data.contendB.accountId, "teardown_balance");
  const contendBefore = data.contendInitialA + data.contendInitialB;
  const contendAfter = finalCA + finalCB;

  const finalOS = getBalance(data.overdraftSender.token, data.overdraftSender.accountId, "teardown_balance");
  const finalOR = getBalance(data.overdraftReceiver.token, data.overdraftReceiver.accountId, "teardown_balance");
  const odBefore = data.overdraftInitialSender + data.overdraftInitialReceiver;
  const odAfter = finalOS + finalOR;

  const finalRS = getBalance(data.replaySender.token, data.replaySender.accountId, "teardown_balance");
  const finalRR = getBalance(data.replayReceiver.token, data.replayReceiver.accountId, "teardown_balance");
  const rpBefore = data.replayInitialSender + data.replayInitialReceiver;
  const rpAfter = finalRS + finalRR;

  console.log(`[Run ID] ${data.runId}`);
  console.log(`[Replay Key] ${data.replayKey}`);
  console.log(
    `[Sustained Conservation] A: ${data.contendInitialA} -> ${finalCA} | B: ${data.contendInitialB} -> ${finalCB} | Total: ${contendBefore} -> ${contendAfter}`
  );
  console.log(
    `[Overdraft Check] Sender: ${data.overdraftInitialSender} -> ${finalOS} | Receiver: ${data.overdraftInitialReceiver} -> ${finalOR} | Total: ${odBefore} -> ${odAfter}`
  );
  console.log(
    `[Idempotency Check] Sender: ${data.replayInitialSender} -> ${finalRS} | Receiver: ${data.replayInitialReceiver} -> ${finalRR} | Total: ${rpBefore} -> ${rpAfter}`
  );

  check(
    { finalCA, finalCB, contendAfter, finalOS, finalOR, odAfter, finalRS, finalRR, rpAfter },
    {
      "sustained: total money conserved": (s) => s.contendAfter === contendBefore,
      "sustained: both balances non-negative": (s) => s.finalCA >= 0 && s.finalCB >= 0,
      "overdraft: sender final balance is 0": (s) => s.finalOS === 0,
      "overdraft: receiver final balance is 1000": (s) => s.finalOR === OVERDRAFT_SEED,
      "overdraft: total money conserved": (s) => s.odAfter === odBefore,
      "replay: sender debited once (9750)": (s) => s.finalRS === REPLAY_SEED - REPLAY_AMOUNT,
      "replay: receiver credited once (250)": (s) => s.finalRR === REPLAY_AMOUNT,
      "replay: total money conserved": (s) => s.rpAfter === rpBefore,
    }
  );
}
