//import exprress create app ----> mongo db ----> schema ---->routes----->controllers---->services
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import cookieParser from "cookie-parser";
import { authRouter } from "./routes/auth.routes.js";
import { account_router } from "./routes/account.route.js";
import transaction_router from "./routes/transaction.route.js";
import system_router from "./routes/system.route.js";
import expense_router from "./routes/expense.route.js";
import aiRouter from "./routes/ai.route.js";
import { ensureDBConnection } from "./config/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

app.set("trust proxy", 1);
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "../public")));

// Ensure MongoDB is connected on serverless cold starts (skipped in tests using mongodb-memory-server)
app.use("/api", async (req, res, next) => {
    if (process.env.NODE_ENV === "test") {
        return next();
    }
    try {
        await ensureDBConnection();
        return next();
    } catch (error) {
        console.error("Database connection error:", error.message);
        return res.status(503).json({
            message: "Database is temporarily unavailable",
            status: false,
        });
    }
});

app.use("/api/auth", authRouter);
app.use("/api/accounts", account_router);
app.use("/api/transaction", transaction_router);
app.use("/api/system", system_router);
app.use("/api/expenses", expense_router);
app.use("/api/ai", aiRouter);

export default app;
