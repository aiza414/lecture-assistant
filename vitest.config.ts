import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "worker/tests/**/*.test.ts", "shared/tests/**/*.test.ts"],
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      "@lecture-assistant/shared": path.resolve(__dirname, "shared/src/index.ts"),
    },
  },
});
