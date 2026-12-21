const nextConfig = {
  output: 'standalone',
  images: {
    unoptimized: true,
  },
  // OAuth discovery for assistant access (task 730). Route folders cannot
  // start with a dot, so the documents live under /api/oauth/meta.
  async rewrites() {
    return [
      { source: '/.well-known/oauth-authorization-server', destination: '/api/oauth/meta/as' },
      { source: '/.well-known/oauth-authorization-server/mcp', destination: '/api/oauth/meta/as' },
      { source: '/.well-known/oauth-protected-resource', destination: '/api/oauth/meta/pr' },
      { source: '/.well-known/oauth-protected-resource/mcp', destination: '/api/oauth/meta/pr' },
    ];
  },
  async redirects() {
    return [
      { source: '/explore', destination: '/investigate', permanent: false },
      // Vercel's domain settings did this before the move to the VPS: one
      // host, so the canonical www URLs are the only ones search engines see.
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'paianjenul.ro' }],
        destination: 'https://www.paianjenul.ro/:path*',
        permanent: true,
      },
      // Plain-http visits to www came through as 200s after the move. Keyed
      // on Cloudflare's Cf-Visitor, not X-Forwarded-Proto: Next sets that to
      // http on local requests, which would redirect the deploy health check.
      {
        source: '/:path*',
        has: [{ type: 'header', key: 'cf-visitor', value: '.*"scheme":"http".*' }],
        destination: 'https://www.paianjenul.ro/:path*',
        permanent: true,
      },
    ];
  },
  experimental: {
    // Remove if not using Server Components
    serverComponentsExternalPackages: ['mongodb'],
    // The PDF report reads its fonts from disk at run time, which file
    // tracing cannot see, so the standalone build would ship without them.
    outputFileTracingIncludes: {
      '/api/report/[cui]': ['./lib/server/fonts/**'],
    },
  },
  webpack(config, { dev }) {
    if (dev) {
      // Reduce CPU/memory from file watching
      config.watchOptions = {
        poll: 2000, // check every 2 seconds
        aggregateTimeout: 300, // wait before rebuilding
        ignored: ['**/node_modules'],
      };
    }
    return config;
  },
  onDemandEntries: {
    maxInactiveAge: 10000,
    pagesBufferLength: 2,
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "ALLOWALL" },
          { key: "Content-Security-Policy", value: "frame-ancestors *;" },
          { key: "Access-Control-Allow-Origin", value: process.env.CORS_ORIGINS || "*" },
          { key: "Access-Control-Allow-Methods", value: "GET, POST, PUT, DELETE, OPTIONS" },
          { key: "Access-Control-Allow-Headers", value: "*" },
        ],
      },
      // The consent screen must never render inside someone else's frame:
      // a framed "Permite" button is a clickjacking target.
      {
        source: "/oauth/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none';" },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
