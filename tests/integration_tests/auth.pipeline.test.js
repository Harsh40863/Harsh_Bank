import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { connectTestDB, cleanTestDB, disconnectTestDB } from "../setup/db.js";
import tokenBlacklistModel from "../../src/models/blacklist.model.js";

describe("Stage 2 (Pipeline Test) — Auth & JWT Blacklist Pipeline", () => {

    beforeAll(async () => {
        // Spin up in-memory replica set and connect Mongoose
        await connectTestDB();
    });

    afterAll(async () => {
        // Clean up connection and stop in-memory MongoDB
        await disconnectTestDB();
    });

    beforeEach(async () => {
        // Clear collections so each test starts with a clean slate
        await cleanTestDB();
    });

    // ========================================================
    // 1. REGISTRATION PIPELINE
    // ========================================================

    it("should successfully register a new user, return 201, and attach auth cookie", async () => {
        const res = await request(app)
            .post("/api/auth/register")
            .send({
                name: "Harsh Vaishnav",
                email: "harsh@test.com",
                password: "password123"
            });

        expect(res.status).toBe(201);
        expect(res.body.user).toBeDefined();
        expect(res.body.user.email).toBe("harsh@test.com");
        expect(res.body.user.name).toBe("Harsh Vaishnav");
        // Security check: password must NEVER be returned in response!
        expect(res.body.user.password).toBeUndefined();
        expect(res.body.token).toBeDefined();

        // Verify Set-Cookie header is sent
        const cookies = res.headers["set-cookie"];
        expect(cookies).toBeDefined();
        expect(cookies.some(c => c.includes("token="))).toBe(true);
    });

    it("should reject duplicate registration with 422 Unprocessable Entity", async () => {
        // 1. Register first user
        await request(app)
            .post("/api/auth/register")
            .send({
                name: "Harsh",
                email: "duplicate@test.com",
                password: "password123"
            });

        // 2. Attempt registering with the same email
        const res = await request(app)
            .post("/api/auth/register")
            .send({
                name: "Another Harsh",
                email: "duplicate@test.com",
                password: "password999"
            });

        expect(res.status).toBe(422);
        expect(res.body.message).toBe("user already exist");
    });

    // ========================================================
    // 2. LOGIN PIPELINE
    // ========================================================

    it("should login registered user and return valid JWT", async () => {
        // 1. Register
        await request(app)
            .post("/api/auth/register")
            .send({
                name: "Alice",
                email: "alice@test.com",
                password: "correct_password"
            });

        // 2. Login with correct password
        const res = await request(app)
            .post("/api/auth/login")
            .send({
                email: "alice@test.com",
                password: "correct_password"
            });

        expect(res.status).toBe(200);
        expect(res.body.token).toBeDefined();
        expect(res.body.user.email).toBe("alice@test.com");
    });

    it("should reject login with incorrect password with 401 Unauthorized", async () => {
        // 1. Register
        await request(app)
            .post("/api/auth/register")
            .send({
                name: "Bob",
                email: "bob@test.com",
                password: "correct_password"
            });

        // 2. Login with wrong password
        const res = await request(app)
            .post("/api/auth/login")
            .send({
                email: "bob@test.com",
                password: "WRONG_PASSWORD"
            });

        expect(res.status).toBe(401);
        expect(res.body.message).toBe("email or password is invalid");
    });

    // ========================================================
    // 3. LOGOUT & JWT BLACKLIST PIPELINE
    // ========================================================

    it("should blacklist token on logout and block subsequent access with 401", async () => {
        // 1. Register and get token
        const regRes = await request(app)
            .post("/api/auth/register")
            .send({
                name: "Charlie",
                email: "charlie@test.com",
                password: "password123"
            });

        const token = regRes.body.token;

        // 2. Verify token can access protected route (/api/accounts)
        const accessBeforeLogout = await request(app)
            .get("/api/accounts")
            .set("Authorization", `Bearer ${token}`);

        // Access is allowed (status is 200)
        expect(accessBeforeLogout.status).toBe(200);

        // 3. Logout using this token (auth.routes.js defines GET /logout)
        const logoutRes = await request(app)
            .get("/api/auth/logout")
            .set("Authorization", `Bearer ${token}`);

        expect(logoutRes.status).toBe(200);
        expect(logoutRes.body.message).toBe("User logged out successfully");

        // 4. Verify token was actually stored in blacklist collection
        const blacklisted = await tokenBlacklistModel.findOne({ token });
        expect(blacklisted).toBeDefined();

        // 5. Try accessing protected route again with the SAME token
        const accessAfterLogout = await request(app)
            .get("/api/accounts")
            .set("Authorization", `Bearer ${token}`);

        // Access must now be REJECTED!
        expect(accessAfterLogout.status).toBe(401);
        expect(accessAfterLogout.body.message).toBe("Unauthorization entry token is invalid");
    });

});
