/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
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
};

export default nextConfig;
