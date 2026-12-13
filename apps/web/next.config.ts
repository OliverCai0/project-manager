import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Internal workspace packages ship TypeScript source.
  transpilePackages: ["@pm/api", "@pm/db", "@pm/shared"],
  poweredByHeader: false,
};

export default nextConfig;
