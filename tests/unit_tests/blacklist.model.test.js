import { describe, it, expect } from "vitest";
import tokenBlacklistModel from "../../src/models/blacklist.model.js";

describe("Unit Test — Token Blacklist Model", () => {

    it("should fail validation if token is missing", async () => {
        // ARRANGE: Empty blacklist entry
        const entry = new tokenBlacklistModel({});

        // ACT
        let error = null;
        try {
            await entry.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeDefined();
        expect(error.errors.token).toBeDefined();
        expect(error.errors.token.message).toBe("token is required for blacklist");
    });

    it("should pass validation with a valid token string", async () => {
        // ARRANGE: Entry with dummy JWT
        const entry = new tokenBlacklistModel({
            token: "header.payload.signature"
        });

        // ACT
        let error = null;
        try {
            await entry.validate();
        } catch (err) {
            error = err;
        }

        // ASSERT
        expect(error).toBeNull();
    });

    it("should have a TTL index configured for automatic 3-day document purging", () => {
        // ACT: Inspect schema indexes
        const indexes = tokenBlacklistModel.schema.indexes();

        // ASSERT: Find index on createdAt with expireAfterSeconds
        const ttlIndex = indexes.find(idx => idx[0].createdAt === 1 && idx[1]?.expireAfterSeconds);

        expect(ttlIndex).toBeDefined();
        expect(ttlIndex[1].expireAfterSeconds).toBe(60 * 60 * 24 * 3); // 259,200 seconds (3 days)
    });

});
