import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { connectTestDB, cleanTestDB, disconnectTestDB } from "../setup/db.js";
import userModel from "../../src/models/user_model.js";
import Account from "../../src/models/account.model.js";
import transaction_model from "../../src/models/transaction.model.js";
import ledger from "../../src/models/ledger.model.js";
import jwt from "jsonwebtoken";

describe("Stage 2 (Pipeline Test) — Anti-Double-Spend Idempotency Pipeline", () => {

    let senderUser, receiverUser;
    let senderAccount, receiverAccount;
    let senderToken;

    beforeAll(async () => {
        await connectTestDB();
    });

    afterAll(async () => {
        await disconnectTestDB();
    });

    beforeEach(async () => {
        await cleanTestDB();

        // 1. Seed Sender User and Account
        senderUser = await userModel.create({
            name: "Sender Alice",
            email: "alice@bank.com",
            password: "password123"
        });

        senderAccount = await Account.create({
            user: senderUser._id,
            status: "active",
            currency: "INR"
        });

        senderToken = jwt.sign(
            { userId: senderUser._id },
            process.env.JWT_SECRET || "test_jwt_secret_key_12345",
            { expiresIn: "1d" }
        );

        // 2. Seed Receiver User and Account
        receiverUser = await userModel.create({
            name: "Receiver Bob",
            email: "bob@bank.com",
            password: "password123"
        });

        receiverAccount = await Account.create({
            user: receiverUser._id,
            status: "active",
            currency: "INR"
        });

        // 3. Seed Sender with ₹1,000 so the dynamic overdraft check passes
        const seedTx = await transaction_model.create({
            toAccount: senderAccount._id,
            ammount: 1000,
            idempotencykey: "seed-alice-idempotency-test",
            status: "completed"
        });

        await ledger.create({
            account: senderAccount._id,
            ammount: 1000,
            transaction: seedTx._id,
            type: "CREDIT",
            category: "Transfer"
        });
    });

    it("should process the first transfer and reject duplicate retries with the same idempotencyKey", async () => {
        const payload = {
            fromAccount: senderAccount._id.toString(),
            toAccount: receiverAccount._id.toString(),
            ammount: 500,
            idempotencyKey: "test-idempotency-key-uuid-12345"
        };

        // ----------------------------------------------------
        // FIRST ATTEMPT: Initial legitimate transfer
        // ----------------------------------------------------
        const firstResponse = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${senderToken}`)
            .send(payload);

        expect(firstResponse.status).toBe(201);
        expect(firstResponse.body.message).toBe("Transaction completed successfully");

        // Verify that MongoDB records exactly 1 transaction document
        const txCount = await transaction_model.countDocuments({
            idempotencykey: payload.idempotencyKey
        });
        expect(txCount).toBe(1);

        // Verify that MongoDB records exactly 1 DEBIT and 1 CREDIT in ledger
        const debitEntries = await ledger.find({
            account: senderAccount._id,
            type: "DEBIT"
        });
        const creditEntries = await ledger.find({
            account: receiverAccount._id,
            type: "CREDIT"
        });

        expect(debitEntries.length).toBe(1);
        expect(creditEntries.length).toBe(1);
        expect(debitEntries[0].ammount).toBe(500);
        expect(creditEntries[0].ammount).toBe(500);

        // ----------------------------------------------------
        // SECOND ATTEMPT: Impatient user click / network retry
        // Exact same payload, same idempotencyKey
        // ----------------------------------------------------
        const retryResponse = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${senderToken}`)
            .send(payload);

        // The banking API must return 200 OK (already completed) instead of deducting again!
        expect(retryResponse.status).toBe(200);
        expect(retryResponse.body.message).toBe("The transaction is already completed");

        // CRITICAL INVARIANT: The ledger must STILL have only 1 DEBIT and 1 CREDIT!
        // No extra ₹500 should have been deducted!
        const totalDebitsAfterRetry = await ledger.countDocuments({
            account: senderAccount._id,
            type: "DEBIT"
        });
        const totalCreditsAfterRetry = await ledger.countDocuments({
            account: receiverAccount._id,
            type: "CREDIT"
        });

        expect(totalDebitsAfterRetry).toBe(1);
        expect(totalCreditsAfterRetry).toBe(1);
    });

    it("should return 200 (never 500) on concurrent duplicate idempotencyKey requests and execute exactly once", async () => {
        const payload = {
            fromAccount: senderAccount._id.toString(),
            toAccount: receiverAccount._id.toString(),
            ammount: 500,
            idempotencyKey: "concurrent-replay-key-uuid-99999"
        };

        const requests = Array.from({ length: 10 }, () =>
            request(app)
                .post("/api/transaction")
                .set("Authorization", `Bearer ${senderToken}`)
                .send(payload)
        );

        const responses = await Promise.all(requests);

        const created = responses.filter((r) => r.status === 201);
        const replayed = responses.filter((r) => r.status === 200);
        const errored = responses.filter((r) => r.status >= 500);

        expect(errored.length).toBe(0);
        expect(created.length).toBe(1);
        expect(replayed.length).toBe(9);
        for (const r of replayed) {
            expect([
                "The transaction is already completed",
                "The transaction is still in process"
            ]).toContain(r.body.message);
        }

        const txCount = await transaction_model.countDocuments({
            idempotencykey: payload.idempotencyKey
        });
        expect(txCount).toBe(1);

        const totalDebits = await ledger.countDocuments({
            account: senderAccount._id,
            type: "DEBIT"
        });
        const totalCredits = await ledger.countDocuments({
            account: receiverAccount._id,
            type: "CREDIT"
        });
        expect(totalDebits).toBe(1);
        expect(totalCredits).toBe(1);

        const refreshedSender = await Account.findById(senderAccount._id);
        const refreshedReceiver = await Account.findById(receiverAccount._id);
        expect(await refreshedSender.getBalance()).toBe(500);
        expect(await refreshedReceiver.getBalance()).toBe(500);
        expect(refreshedSender.version).toBe(1);
    });

});
