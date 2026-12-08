import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Keep the fixture DOM free of the floating dev-tools badge.
  devIndicators: false,
  // Do not write AGENTS.md into the demo folder on `next dev`.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // This folder lives inside a bigger repo with its own lockfile; pin the root here.
  turbopack: { root: path.join(__dirname) },
  outputFileTracingRoot: path.join(__dirname),
};

export default nextConfig;
