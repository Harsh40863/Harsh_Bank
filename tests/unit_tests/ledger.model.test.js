import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import ledger from "../../src/models/ledger.model.js";

describe("Unit Test — Ledger Model & Immutability Rules", () => {

    const dummyAccountId = new mongoose.Types.ObjectId();
    const dummyTransactionId = new mongoose.Types.ObjectId();

    // ========================================================
    // 1. SCHEMA VALIDATION TESTS
    // ========================================================

    it("should fail validation if account is missing", async () => {
        const entry = new ledger({
            ammount: 1000,
            transaction: dummyTransactionId,
            type: "CREDIT"
        });

        let error = null;
        try {
            await entry.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.account).toBeDefined();
        expect(error.errors.account.message).toBe("ledger must be associated with the account");
    });

    it("should fail validation if ammount is missing", async () => {
        const entry = new ledger({
            account: dummyAccountId,
            transaction: dummyTransactionId,
            type: "CREDIT"
        });

        let error = null;
        try {
            await entry.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.ammount).toBeDefined();
        expect(error.errors.ammount.message).toBe("ammount is required");
    });

    it("should fail validation if type is not CREDIT or DEBIT", async () => {
        const entry = new ledger({
            account: dummyAccountId,
            transaction: dummyTransactionId,
            ammount: 500,
            type: "TRANSFER" // Invalid enum value!
        });

        let error = null;
        try {
            await entry.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.type).toBeDefined();
        expect(error.errors.type.message).toBe("Type can be Debit or Credit");
    });

    it("should assign default category 'Other' if not specified", async () => {
        const entry = new ledger({
            account: dummyAccountId,
            transaction: dummyTransactionId,
            ammount: 250,
            type: "DEBIT"
        });

        await entry.validate();
        expect(entry.category).toBe("Other");
    });

    // ========================================================
    // 2. FINANCIAL IMMUTABILITY HOOK TESTS
    // ========================================================

    it("should throw an error when attempting updateOne on ledger", async () => {
        await expect(
            ledger.updateOne({ _id: new mongoose.Types.ObjectId() }, { ammount: 9999 })
        ).rejects.toThrow("Ledger entries are immutable and cannot be modified or deleted");
    });

    it("should throw an error when attempting deleteOne on ledger", async () => {
        await expect(
            ledger.deleteOne({ _id: new mongoose.Types.ObjectId() })
        ).rejects.toThrow("Ledger entries are immutable and cannot be modified or deleted");
    });

    it("should throw an error when attempting deleteMany on ledger", async () => {
        await expect(
            ledger.deleteMany({})
        ).rejects.toThrow("Ledger entries are immutable and cannot be modified or deleted");
    });

    it("should throw an error when attempting findOneAndUpdate on ledger", async () => {
        await expect(
            ledger.findOneAndUpdate({ _id: new mongoose.Types.ObjectId() }, { ammount: 500 })
        ).rejects.toThrow("Ledger entries are immutable and cannot be modified or deleted");
    });

});
