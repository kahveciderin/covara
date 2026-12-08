import { defineConfig } from "vitest/config";
import path from "path";

// The workerd smoke test (`pnpm test:workers`). Kept apart from the default
// suite: vitest.config.ts includes only src/** and tests/**, so tests-workers/
// never runs under `pnpm test`. The test bundles tests-workers/worker.ts with
// esbuild and runs it in Miniflare (local workerd, no network).
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests-workers/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: "forks",
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
