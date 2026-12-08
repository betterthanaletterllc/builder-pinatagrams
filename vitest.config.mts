import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Unit and flow tests for the server code (checkout, the multi-address
// cart). The older source-guard tests in tests/*.test.mjs still run with
// `node --test`; `npm test` runs both.
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
