import path from "node:path";

import type { NextConfig } from "next";

const browserSecurityHeaders = [
  {
    key: "Content-Security-Policy",
    value:
      "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  },
  { key: "Permissions-Policy", value: "camera=(), geolocation=(), microphone=()" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
];

const nextConfig: NextConfig = {
  async redirects() {
    return [{ source: "/discs/candidate", destination: "/discs", permanent: false }];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: browserSecurityHeaders,
      },
    ];
  },
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  outputFileTracingIncludes: {
    "/*": ["../../packages/data-access/drizzle/**/*"],
  },
  poweredByHeader: false,
  serverExternalPackages: ["@rip-dvd/data-access"],
};

export default nextConfig;
