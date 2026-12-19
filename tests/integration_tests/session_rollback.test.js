import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { connectTestDB, cleanTestDB, disconnectTestDB } from "../setup/db.js";
import userModel from "../../src/models/user_model.js";
import Account from "../../src/models/account.model.js";
import transaction_model from "../../src/models/transaction.model.js";
import ledger from "../../src/models/ledger.model.js";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

describe("Stage 2 (Pipeline Test) — MongoDB Client Session & ACID Rollback", () => {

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

        senderUser = await userModel.create({
            name: "Alice Sender",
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

        receiverUser = await userModel.create({
            name: "Bob Receiver",
            email: "bob@bank.com",
            password: "password123"
        });

        receiverAccount = await Account.create({
            user: receiverUser._id,
            status: "active",
            currency: "INR"
        });
    });

    // ========================================================
    // 1. REJECTION & ZERO-WRITE TESTS
    // ========================================================

    it("should abort and write 0 entries if receiver account does not exist", async () => {
        const nonExistentAccountId = new mongoose.Types.ObjectId().toString();

        const res = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${senderToken}`)
            .send({
                fromAccount: senderAccount._id.toString(),
                toAccount: nonExistentAccountId,
                ammount: 1000,
                idempotencyKey: "rollback-key-001"
            });

        expect(res.status).toBe(404);
        expect(res.body.message).toBe("One or both accounts are not valid");

        // Verify total atomicity: absolutely NO transaction or ledger records created
        const txCount = await transaction_model.countDocuments();
        const ledgerCount = await ledger.countDocuments();

        expect(txCount).toBe(0);
        expect(ledgerCount).toBe(0);
    });

    it("should reject transfer and abort if sender account is frozen", async () => {
        // Freeze the sender's account
        senderAccount.status = "frozen";
        await senderAccount.save();

        const res = await request(app)
            .post("/api/transaction")
            .set("Authorization", `Bearer ${senderToken}`)
            .send({
                fromAccount: senderAccount._id.toString(),
                toAccount: receiverAccount._id.toString(),
                ammount: 250,
                idempotencyKey: "rollback-key-002"
            });

        expect(res.status).toBe(400);
        expect(res.body.message).toBe("Both accounts must be active");

        // Assert 0 database mutations
        expect(await transaction_model.countDocuments()).toBe(0);
        expect(await ledger.countDocuments()).toBe(0);
    });

    // ========================================================
    // 2. MID-TRANSACTION FAILURE & ACID ABORT SIMULATION
    // ========================================================

    it("should execute session.abortTransaction() and roll back all writes if an error occurs before commit", async () => {
        // We will simulate a mid-transaction crash:
        // By spying on ledger.prototype.save and making it throw an artificial error
        // on the SECOND save (the CREDIT ledger entry for the receiver).
        //
        // What SHOULD happen:
        // 1. The transaction document was saved.
        // 2. The DEBIT ledger entry was saved.
        // 3. The CREDIT ledger throws an error.
        // 4. The catch block catches the error and executes session.abortTransaction().
        // 5. MongoDB completely undoes step 1 and step 2!

        // Seed Sender with ₹1,000 so the transfer reaches the ledger write phase
        const seedTx = await transaction_model.create({
            toAccount: senderAccount._id,
            ammount: 1000,
            idempotencykey: "seed-alice-rollback-test",
            status: "completed"
        });
        await ledger.create({
            account: senderAccount._id,
            ammount: 1000,
            transaction: seedTx._id,
            type: "CREDIT",
            category: "Transfer"
        });

        let callCount = 0;
        const originalSave = ledger.prototype.save;
        ledger.prototype.save = async function (options) {
            callCount++;
            if (callCount === 2) {
                // Throw simulated database failure on the receiver's credit entry
                throw new Error("Simulated Database Oplog Crash on Receiver Credit");
            }
            return originalSave.call(this, options);
        };

        try {
            const res = await request(app)
                .post("/api/transaction")
                .set("Authorization", `Bearer ${senderToken}`)
                .send({
                    fromAccount: senderAccount._id.toString(),
                    toAccount: receiverAccount._id.toString(),
                    ammount: 750,
                    idempotencyKey: "acid-crash-test-key-003"
                });

            // The controller catch block must return 500
            expect(res.status).toBe(500);
            expect(res.body.message).toBe("Transaction failed");
            expect(res.body.error).toContain("Simulated Database Oplog Crash");

            // CRITICAL ACID TEST:
            // Even though the version bump, transaction.save(), and debitLedger.save()
            // were executed, session.abortTransaction() rolled them all back completely!
            const totalTxInDB = await transaction_model.countDocuments();
            const totalLedgerInDB = await ledger.countDocuments();
            const refreshedSender = await Account.findById(senderAccount._id);

            // Only the initial seed transaction and seed ledger entry should remain
            expect(totalTxInDB).toBe(1);
            expect(totalLedgerInDB).toBe(1);
            expect(refreshedSender.version).toBe(0);
            expect(await refreshedSender.getBalance()).toBe(1000);

        } finally {
            // Restore original save method
            ledger.prototype.save = originalSave;
        }
    });

});
