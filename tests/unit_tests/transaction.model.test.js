import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import transaction from "../../src/models/transaction.model.js";

describe("Unit Test — Transaction Model", () => {

    it("should fail validation if ammount is missing", async () => {
        // ARRANGE: Transaction without amount
        const tx = new transaction({
            idempotencykey: "key-123",
            status: "pending"
        });

        // ACT
        let error = null;
        try {
            await tx.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeDefined();
        expect(error.errors.ammount).toBeDefined();
        expect(error.errors.ammount.message).toBe("Ammount is required for creating a transaction");
    });

    it("should fail validation if ammount is negative", async () => {
        // ARRANGE: Transaction with negative amount
        const tx = new transaction({
            ammount: -50,
            idempotencykey: "key-123",
            status: "pending"
        });

        // ACT
        let error = null;
        try {
            await tx.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeDefined();
        expect(error.errors.ammount).toBeDefined();
        expect(error.errors.ammount.message).toBe("transaction cannot be negative");
    });

    it("should fail validation if idempotencykey is missing", async () => {
        // ARRANGE: Transaction without idempotency key
        const tx = new transaction({
            ammount: 100,
            status: "pending"
        });

        // ACT
        let error = null;
        try {
            await tx.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT: Crucial for preventing duplicate transactions
        expect(error).toBeDefined();
        expect(error.errors.idempotencykey).toBeDefined();
        expect(error.errors.idempotencykey.message).toBe("Idempotency is required for creating a transaction");
    });

    it("should fail validation if status is not an allowed enum value", async () => {
        // ARRANGE: Unknown status
        const tx = new transaction({
            ammount: 500,
            idempotencykey: "key-456",
            status: "unknown_status"
        });

        // ACT
        let error = null;
        try {
            await tx.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeDefined();
        expect(error.errors.status).toBeDefined();
        expect(error.errors.status.message).toBe("status can be pending complete failed or reversed");
    });

    it("should pass validation with valid transaction attributes", async () => {
        // ARRANGE: Valid transaction
        const tx = new transaction({
            fromAccount: new mongoose.Types.ObjectId(),
            toAccount: new mongoose.Types.ObjectId(),
            ammount: 1000,
            idempotencykey: "test-unique-key-999",
            status: "completed"
        });

        // ACT
        let error = null;
        try {
            await tx.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT: Validates successfully
        expect(error).toBeNull();
    });

});
