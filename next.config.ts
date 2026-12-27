import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Enable bundle analysis in development
  ...(process.env.ANALYZE === 'true' && {
    webpack: (config, { isServer }) => {
      if (!isServer) {
        config.resolve.fallback = {
          ...config.resolve.fallback,
          fs: false,
        };
      }
      return config;
    },
  }),
  
  // Disable image optimization to prevent Vercel transformations
  images: {
    unoptimized: true, // Disable Next.js image optimization
    dangerouslyAllowSVG: true,
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },
  
  // Performance optimizations
  experimental: {
    // Temporarily disabled due to build hanging
    // optimizePackageImports: ['@vercel/kv', 'maplibre-gl'],
  },
  
  // Allow accessing the dev server from local network
  allowedDevOrigins: ['192.168.1.143', 'obscontrol2.ddns.net'],
  
  // Compression
  compress: true,
  
  // Security headers
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), payment=()',
          },
        ],
      },
      {
        source: '/:path(overlay|map)',
        headers: [
          // Allow embedding the overlay & map (e.g., OBS) via CSP frame-ancestors
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors *; default-src 'self' blob: data: https:; img-src 'self' https: data:; script-src 'self' https://cdn.jsdelivr.net https://*.firebaseio.com https://www.googletagmanager.com https://static.cloudflareinsights.com 'unsafe-inline' 'unsafe-eval'; connect-src 'self' http: https: ws: wss:; style-src 'self' 'unsafe-inline' https:; worker-src 'self' blob:;",
          },
          {
            key: 'Permissions-Policy',
            value: 'geolocation=()'
          },
          // Force no caching for OBS browser sources
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate, max-age=0',
          },
          {
            key: 'Pragma',
            value: 'no-cache',
          },
          {
            key: 'Expires',
            value: '0',
          },
          {
            key: 'ETag',
            value: '',
          },
        ],
      },
    ];
  },
  

};

export default nextConfig;
