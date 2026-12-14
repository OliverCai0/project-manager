import { defineConfig } from "vitest/config";

// tsconfig uses jsx: "preserve" for Next.js; tests need the automatic JSX runtime instead.
// Vite 8 transforms TS/JSX with Oxc.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  test: { include: ["src/**/*.test.{ts,tsx}"], environment: "node" },
});
