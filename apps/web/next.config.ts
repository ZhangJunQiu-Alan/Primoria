import type { NextConfig } from "next";
import withBundleAnalyzer from "@next/bundle-analyzer";
import path from "node:path";

const isDevelopment = process.env.NODE_ENV !== "production";
const browserCdnOrigins = "https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh";
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${browserCdnOrigins} https://challenges.cloudflare.com${isDevelopment ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' ${browserCdnOrigins} https://challenges.cloudflare.com${isDevelopment ? " ws: http:" : ""}`,
  "media-src 'self' blob: https:",
  "frame-src 'self' blob: https://challenges.cloudflare.com",
  `worker-src 'self' blob: ${browserCdnOrigins}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  distDir: process.env.NEXT_DIST_DIR,
  devIndicators: false,
  serverExternalPackages: [
    "jsdom",
    "pdf-parse",
    "@napi-rs/canvas",
    "shiki",
    "echarts",
    "mathjs",
    "mermaid",
    "matter-js",
  ],
  turbopack: {
    root: path.join(process.cwd(), "../.."),
  },
  // Files read at run time by path rather than imported: Next's tracer cannot
  // see them, so ship them with every server function explicitly.
  outputFileTracingRoot: path.join(process.cwd(), "../.."),
  outputFileTracingIncludes: {
    "/**": [
      "../../node_modules/.pnpm/pdf-parse@*/node_modules/pdf-parse/dist/worker/**",
      // Tutor skills, read from disk at run time (apps/agent/src/skills-dir.mjs).
      "../agent/skills/**",
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default withBundleAnalyzer({
  enabled: process.env.ANALYZE === "true",
})(nextConfig);
