import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { connectTestDB, cleanTestDB, disconnectTestDB } from "../setup/db.js";
import userModel from "../../src/models/user_model.js";
import Account from "../../src/models/account.model.js";

describe("Stage 3 (E2E Test) — Complete Banking Customer Journey", () => {

    beforeAll(async () => {
        await connectTestDB();
        await cleanTestDB();
    });

    afterAll(async () => {
        await disconnectTestDB();
    });

    it("should execute the full customer lifecycle: Register -> Open Account -> Fund -> Transfer -> Track Expense -> Logout", async () => {

        // ========================================================
        // 1. REGISTER & LOGIN CUSTOMER (Alice)
        // ========================================================
        const aliceReg = await request(app)
            .post("/api/auth/register")
            .send({
                name: "Alice Wonderland",
                email: "alice.journey@harshbank.com",
                password: "securePassword123"
            });

        expect(aliceReg.status).toBe(201);
        const aliceToken = aliceReg.body.token;
        const aliceUserId = aliceReg.body.user._id;
        expect(aliceToken).toBeDefined();

        // ========================================================
        // 2. OPEN BANK ACCOUNT FOR ALICE
        // ========================================================
        const aliceAccRes = await request(app)
            .post("/api/accounts")
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(aliceAccRes.status).toBe(201);
        const aliceAccountId = aliceAccRes.body.account._id;
        expect(aliceAccountId).toBeDefined();

        // Initial balance check: must be ₹0
        const initialBalRes = await request(app)
            .get(`/api/accounts/${aliceAccountId}/balance`)
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(initialBalRes.status).toBe(200);
        expect(initialBalRes.body.balance).toBe(0);

        // ========================================================
        // 3. SYSTEM USER FUNDS ALICE'S ACCOUNT (₹10,000)
        // ========================================================
        // Create bank system user and bank reserve account
        const bankAdmin = await userModel.create({
            name: "Harsh Bank Core",
            email: "core.bank@harshbank.com",
            password: "adminPassword123",
            systemUser: true
        });

        const bankAccount = await Account.create({
            user: bankAdmin._id,
            status: "active",
            currency: "INR"
        });

        const adminToken = (await request(app)
            .post("/api/auth/login")
            .send({
                email: "core.bank@harshbank.com",
                password: "adminPassword123"
            })).body.token;

        // Admin injects initial fund of ₹10,000 into Alice's account
        const fundingRes = await request(app)
            .post("/api/transaction/system/initial-fund")
            .set("Authorization", `Bearer ${adminToken}`)
            .send({
                toAccount: aliceAccountId,
                ammount: 10000,
                idempotentKey: "initial-funding-alice-001"
            });

        expect(fundingRes.status).toBe(201);

        // Verify Alice's balance is now ₹10,000
        const fundedBalRes = await request(app)
            .get(`/api/accounts/${aliceAccountId}/balance`)
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(fundedBalRes.status).toBe(200);
        expect(fundedBalRes.body.balance).toBe(10000);

        // ========================================================
        // 4. REGISTER RECIPIENT (Bob) & OPEN ACCOUNT
        // ========================================================
        const bobReg = await request(app)
            .post("/api/auth/register")
            .send({
                name: "Bob Builder",
                email: "bob.journey@harshbank.com",
                password: "password123"
            });

        const bobToken = bobReg.body.token;
        const bobAccRes = await request(app)
            .post("/api/accounts")
            .set("Authorization", `Bearer ${bobToken}`);

        const bobAccountId = bobAccRes.body.account._id;

        // ========================================================
        // 5. PEER-TO-PEER TRANSFER (Alice -> Bob ₹3,500)
        // ========================================================
        const transferRes = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${aliceToken}`)
            .send({
                fromAccount: aliceAccountId,
                toAccount: bobAccountId,
                ammount: 3500,
                idempotencyKey: "alice-to-bob-e2e-tx-001",
                category: "Transfer"
            });

        expect(transferRes.status).toBe(201);
        expect(transferRes.body.message).toBe("Transaction completed successfully");

        // Verify balances after transfer:
        // Alice: 10,000 - 3,500 = ₹6,500
        const aliceFinalBal = await request(app)
            .get(`/api/accounts/${aliceAccountId}/balance`)
            .set("Authorization", `Bearer ${aliceToken}`);
        expect(aliceFinalBal.body.balance).toBe(6500);

        // Bob: 0 + 3,500 = ₹3,500
        const bobFinalBal = await request(app)
            .get(`/api/accounts/${bobAccountId}/balance`)
            .set("Authorization", `Bearer ${bobToken}`);
        expect(bobFinalBal.body.balance).toBe(3500);

        // ========================================================
        // 6. RECORD AN EXPENSE FOR ALICE
        // ========================================================
        const expenseRes = await request(app)
            .post("/api/expenses")
            .set("Authorization", `Bearer ${aliceToken}`)
            .send({
                accountId: aliceAccountId,
                amount: 450,
                category: "Food",
                note: "Dinner at Taj"
            });

        expect(expenseRes.status).toBe(201);

        // Verify Alice can fetch her expenses
        const getExpensesRes = await request(app)
            .get("/api/expenses")
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(getExpensesRes.status).toBe(200);
        expect(getExpensesRes.body.expenses.length).toBeGreaterThanOrEqual(1);

        // ========================================================
        // 7. LOGOUT & VERIFY SESSION TERMINATION
        // ========================================================
        const logoutRes = await request(app)
            .get("/api/auth/logout")
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(logoutRes.status).toBe(200);

        // Subsequent call with dead token must be rejected with 401
        const unauthorizedRes = await request(app)
            .get(`/api/accounts/${aliceAccountId}/balance`)
            .set("Authorization", `Bearer ${aliceToken}`);

        expect(unauthorizedRes.status).toBe(401);
        expect(unauthorizedRes.body.message).toBe("Unauthorization entry token is invalid");
    });

});
