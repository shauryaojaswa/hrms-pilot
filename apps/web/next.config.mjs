/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The container image runs the standalone server: a self-contained Next.js
  // build with its own minimal node_modules, instead of the whole workspace
  // and the build toolchain.
  output: 'standalone',
  transpilePackages: [],
  eslint: { ignoreDuringBuilds: true },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000'}/:path*`,
      },
    ];
  },
  // Baseline browser security headers on every route (verified on live web via
  // OWASP-style header probe: HSTS, nosniff, clickjacking protection and referrer policy).
  // CSP is intentionally NOT set to a breaking policy without nonces.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
