import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";

// Set predictable environment variables for test execution
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_jwt_secret_key_12345";
process.env.NODE_ENV = "test";

let replSet = null;

/**
 * Connect to an in-memory MongoDB replica set.
 * Replica set is strictly required for MongoDB Client Sessions and ACID transactions.
 */
export async function connectTestDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
  });

  const uri = replSet.getUri();
  await mongoose.connect(uri);
}

/**
 * Clears all collections between tests to guarantee isolated test state.
 */
export async function cleanTestDB() {
  if (mongoose.connection.readyState !== 0) {
    const collections = mongoose.connection.collections;
    for (const key in collections) {
      await collections[key].deleteMany({});
    }
  }
}

/**
 * Stops mongoose connection and shuts down the in-memory server cleanly.
 */
export async function disconnectTestDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  }
  if (replSet) {
    await replSet.stop();
  }
}
