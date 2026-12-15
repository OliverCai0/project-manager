import { defineConfig } from "vitest/config";

// DB-backed tests boot an in-memory Postgres (PGlite); allow for slow CI runners.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    ...(process.env.VITEST_MAX_WORKERS ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) } : {}),
  },
});
