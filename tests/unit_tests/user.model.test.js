import { describe, it, expect } from "vitest";
import userModel from "../../src/models/user_model.js";
import bcrypt from "bcryptjs";

describe("Unit Test — User Model Validations", () => {

    it("should fail validation if email is missing", async () => {
        // ARRANGE: Create a user object without an email
        const user = new userModel({
            name: "Harsh",
            password: "password123"
        });

        // ACT: Run Mongoose async validation
        let validationError;
        try {
            await user.validate();
        } catch (err) {
            validationError = err;
        }

        // ASSERT: Check that validation failed and pointed specifically to the 'email' field
        expect(validationError).toBeDefined();
        expect(validationError.errors.email).toBeDefined();
        expect(validationError.errors.email.message).toBe("email is required for creating user");
    });

    it("should fail validation if email format is invalid", async () => {
        // ARRANGE: Provide an email that violates our regex: 'not-an-email'
        const user = new userModel({
            email: "not-an-email",
            name: "Harsh",
            password: "password123"
        });

        // ACT
        let validationError;
        try {
            await user.validate();
        } catch (err) {
            validationError = err;
        }

        // ASSERT
        expect(validationError).toBeDefined();
        expect(validationError.errors.email).toBeDefined();
        expect(validationError.errors.email.message).toBe("Please fill a valid email address");
    });

    it("should fail validation if password is fewer than 6 characters", async () => {
        // ARRANGE: Provide a 4-character password
        const user = new userModel({
            email: "harsh@test.com",
            name: "Harsh",
            password: "1234"
        });

        // ACT
        let validationError;
        try {
            await user.validate();
        } catch (err) {
            validationError = err;
        }

        // ASSERT: Should catch minlength violation
        expect(validationError).toBeDefined();
        expect(validationError.errors.password).toBeDefined();
        expect(validationError.errors.password.message).toBe("password should contain more than 6 letters");
    });

    it("should pass validation with valid user details", async () => {
        // ARRANGE: Valid details
        const user = new userModel({
            email: "harsh@test.com",
            name: "Harsh",
            password: "strongpassword"
        });

        // ACT
        let validationError = null;
        try {
            await user.validate();
        } catch (err) {
            validationError = err;
        }

        // ASSERT: Error should be null (meaning validation passed)
        expect(validationError).toBeNull();
    });

    it("should successfully compare plain password against hashed password using comparePassword method", async () => {
        // ARRANGE: Manually hash a password as bcrypt would
        const plainPassword = "mySecretPassword123";
        const hashedPassword = await bcrypt.hash(plainPassword, 10);

        const user = new userModel({
            email: "harsh@test.com",
            name: "Harsh",
            password: hashedPassword
        });

        // ACT: Test user.comparePassword method
        const isMatch = await user.comparePassword(plainPassword);
        const isWrongMatch = await user.comparePassword("wrongPassword");

        // ASSERT: True for correct password, false for wrong
        expect(isMatch).toBe(true);
        expect(isWrongMatch).toBe(false);
    });

});
