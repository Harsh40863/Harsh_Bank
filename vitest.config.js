import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    testTimeout: 60000, // 60s timeout for transaction & replica set tests
    hookTimeout: 60000, // 60s hook timeout for in-memory MongoReplSet initialization
  },
});
