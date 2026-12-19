import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import { connectTestDB, cleanTestDB, disconnectTestDB } from "../setup/db.js";
import userModel from "../../src/models/user_model.js";
import Account from "../../src/models/account.model.js";
import transaction_model from "../../src/models/transaction.model.js";
import ledger from "../../src/models/ledger.model.js";

describe("Stage 2 (Concurrency Test) — Version Counter & Dynamic Overdraft Prevention", () => {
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

        const senderUser = await userModel.create({
            name: "Alice Sender",
            email: "alice.overdraft@bank.com",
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

        const receiverUser = await userModel.create({
            name: "Bob Receiver",
            email: "bob.overdraft@bank.com",
            password: "password123"
        });

        receiverAccount = await Account.create({
            user: receiverUser._id,
            status: "active",
            currency: "INR"
        });
    });

    async function seedBalance(account, amount, key) {
        const seedTx = await transaction_model.create({
            toAccount: account._id,
            ammount: amount,
            idempotencykey: key,
            status: "completed"
        });
        await ledger.create({
            account: account._id,
            ammount: amount,
            transaction: seedTx._id,
            type: "CREDIT",
            category: "Transfer"
        });
    }

    it("should reject an overdraft attempt and leave balance and version unchanged", async () => {
        await seedBalance(senderAccount, 100, "seed-single-overdraft");

        const res = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${senderToken}`)
            .send({
                fromAccount: senderAccount._id.toString(),
                toAccount: receiverAccount._id.toString(),
                ammount: 200,
                idempotencyKey: "single-overdraft-attempt"
            });

        expect(res.status).toBe(400);
        expect(res.body.message).toContain("Insufficient balance");

        const refreshedSender = await Account.findById(senderAccount._id);
        expect(await refreshedSender.getBalance()).toBe(100);
        expect(refreshedSender.version).toBe(0);
    });

    it("should allow exactly 5 of 10 concurrent ₹200 debits from a ₹1,000 balance with zero negative balance", async () => {
        await seedBalance(senderAccount, 1000, "seed-concurrent-overdraft");

        const requests = Array.from({ length: 10 }, (_, idx) =>
            request(app)
                .post("/api/transaction")
                .set("Authorization", `Bearer ${senderToken}`)
                .send({
                    fromAccount: senderAccount._id.toString(),
                    toAccount: receiverAccount._id.toString(),
                    ammount: 200,
                    idempotencyKey: `concurrent-overdraft-${idx}`
                })
        );

        const responses = await Promise.all(requests);

        const succeeded = responses.filter((r) => r.status === 201);
        const rejected = responses.filter((r) => r.status === 400);
        const errored = responses.filter((r) => r.status >= 500);

        expect(errored.length).toBe(0);
        expect(succeeded.length).toBe(5);
        expect(rejected.length).toBe(5);
        for (const r of rejected) {
            expect(r.body.message).toContain("Insufficient balance");
        }

        const refreshedSender = await Account.findById(senderAccount._id);
        const refreshedReceiver = await Account.findById(receiverAccount._id);

        const senderBalance = await refreshedSender.getBalance();
        const receiverBalance = await refreshedReceiver.getBalance();

        expect(senderBalance).toBe(0);
        expect(receiverBalance).toBe(1000);
        expect(senderBalance + receiverBalance).toBe(1000);
        expect(refreshedSender.version).toBe(5);
    });
});
