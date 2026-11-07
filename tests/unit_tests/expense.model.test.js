import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import Expense from "../../src/models/expense.model.js";

describe("Unit Test — Expense Model", () => {

    it("should fail validation if user is missing", async () => {
        const expense = new Expense({
            account: new mongoose.Types.ObjectId(),
            amount: 150,
            category: "Food"
        });

        let error = null;
        try {
            await expense.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.user).toBeDefined();
        expect(error.errors.user.message).toBe("Expense must be associated with a user");
    });

    it("should fail validation if account is missing", async () => {
        const expense = new Expense({
            user: new mongoose.Types.ObjectId(),
            amount: 150,
            category: "Food"
        });

        let error = null;
        try {
            await expense.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.account).toBeDefined();
        expect(error.errors.account.message).toBe("Expense must be associated with an account");
    });

    it("should fail validation if amount is less than ₹0.01", async () => {
        const expense = new Expense({
            user: new mongoose.Types.ObjectId(),
            account: new mongoose.Types.ObjectId(),
            amount: 0, // Less than minimum 0.01!
            category: "Food"
        });

        let error = null;
        try {
            await expense.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.amount).toBeDefined();
        expect(error.errors.amount.message).toBe("Expense amount must be at least ₹0.01");
    });

    it("should fail validation if category is missing", async () => {
        const expense = new Expense({
            user: new mongoose.Types.ObjectId(),
            account: new mongoose.Types.ObjectId(),
            amount: 250
        });

        let error = null;
        try {
            await expense.validate();
        } catch (err) {
            error = err;
        }

        expect(error).toBeDefined();
        expect(error.errors.category).toBeDefined();
        expect(error.errors.category.message).toBe("Category is required");
    });

    it("should pass validation with valid expense data and assign default empty strings for optional fields", async () => {
        const expense = new Expense({
            user: new mongoose.Types.ObjectId(),
            account: new mongoose.Types.ObjectId(),
            amount: 500,
            category: "Shopping"
        });

        await expense.validate();
        expect(expense.note).toBe("");
        expect(expense.subcategory).toBe("");
        expect(expense.date).toBeInstanceOf(Date);
    });

});
