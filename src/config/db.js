import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

let connectPromise = null;
let seeded = false;

async function ensureBankAccountSeeded() {
    if (seeded) return;
    seeded = true;

    try {
        const userModel = (await import("../models/user_model.js")).default;
        const Account = (await import("../models/account.model.js")).default;

        let bankUser = await userModel.findOne({ email: "bank@harshbank.com" });
        if (!bankUser) {
            try {
                bankUser = await userModel.create({
                    email: "bank@harshbank.com",
                    name: "bank",
                    password: "bankpassword",
                    systemUser: true,
                });
                console.log("Seeded default bank user: bank@harshbank.com / bankpassword");
            } catch (dupErr) {
                if (dupErr?.code === 11000) {
                    bankUser = await userModel.findOne({ email: "bank@harshbank.com" });
                } else {
                    throw dupErr;
                }
            }
        }

        if (!bankUser) return;

        const BANK_ACCOUNT_ID = "000000000000000000000000";
        await Account.deleteMany({ user: bankUser._id, _id: { $ne: BANK_ACCOUNT_ID } });

        const bankAccount = await Account.findOne({ _id: BANK_ACCOUNT_ID });
        if (!bankAccount) {
            try {
                await Account.create({
                    _id: BANK_ACCOUNT_ID,
                    user: bankUser._id,
                    status: "active",
                    currency: "INR",
                });
                console.log("Seeded default bank account for bank user with ID: 000000000000000000000000");
            } catch (dupErr) {
                if (dupErr?.code !== 11000) throw dupErr;
            }
        }
    } catch (seedErr) {
        seeded = false;
        console.log("Error seeding bank user:", seedErr.message);
    }
}

/**
 * Serverless-safe cached MongoDB connector.
 * Reuses active connection across warm Vercel Function invocations and never exits the process.
 */
export async function ensureDBConnection() {
    if (mongoose.connection.readyState === 1) {
        return mongoose.connection;
    }

    if (!process.env.MONGO_URI) {
        throw new Error("MONGO_URI environment variable is not set");
    }

    if (!connectPromise) {
        connectPromise = mongoose
            .connect(process.env.MONGO_URI)
            .then(async (m) => {
                console.log("server is connected to db");
                await ensureBankAccountSeeded();
                return m.connection;
            })
            .catch((error) => {
                connectPromise = null;
                throw error;
            });
    }

    return connectPromise;
}

const connectToDB = () => {
    ensureDBConnection().catch((error) => {
        console.log("error connecting to db", error.message);
        process.exit(1);
    });
};

export default connectToDB;
