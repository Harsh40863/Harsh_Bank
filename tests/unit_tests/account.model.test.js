import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import Account from "../../src/models/account.model.js";

describe("Unit Test — Account Model", () => {

    it("should fail validation if user is missing", async () => {
        // ARRANGE: Account without an owner user ID
        const account = new Account({
            currency: "INR"
        });

        // ACT
        let error = null;
        try {
            await account.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeDefined();
        expect(error.errors.user).toBeDefined();
        expect(error.errors.user.message).toBe("account must be associated with a user");
    });

    it("should default status to 'active' and currency to 'INR'", async () => {
        // ARRANGE: Valid user ID, omitting status and currency
        const account = new Account({
            user: new mongoose.Types.ObjectId()
        });

        // ACT
        await account.validate();

        // ASSERT: Check default schema values
        expect(account.status).toBe("active");
        expect(account.currency).toBe("INR");
    });

    it("should fail validation if status is not 'active', 'frozen', or 'closed'", async () => {
        // ARRANGE: Invalid status string
        const account = new Account({
            user: new mongoose.Types.ObjectId(),
            status: "suspended" // Invalid status!
        });

        // ACT
        let error = null;
        try {
            await account.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT: Validates status enum
        expect(error).toBeDefined();
        expect(error.errors.status).toBeDefined();
        expect(error.errors.status.message).toBe("the account can be active, frozen or closed");
    });

    it("should pass validation with valid account attributes", async () => {
        // ARRANGE: Completely valid account
        const account = new Account({
            user: new mongoose.Types.ObjectId(),
            status: "frozen",
            currency: "USD"
        });

        // ACT
        let error = null;
        try {
            await account.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT: Valid document passes without errors
        expect(error).toBeNull();
    });

});
