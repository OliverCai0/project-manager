import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// tsconfig uses jsx: "preserve" for Next.js; tests need the automatic JSX runtime instead.
// Vite 8 transforms TS/JSX with Oxc.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  // Mirror tsconfig's "@/*" → "./src/*" path alias.
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
    ...(process.env.VITEST_MAX_WORKERS ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) } : {}),
  },
});
