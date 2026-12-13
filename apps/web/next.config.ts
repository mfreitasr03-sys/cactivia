import type { NextConfig } from 'next';

const config: NextConfig = {
  // Pacotes do workspace exportam TypeScript.
  transpilePackages: ['@retorna/core', '@retorna/config', '@retorna/db'],
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // O token de convite fica no fragmento (#); ainda assim, nunca enviar caminho completo a terceiros.
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          {
            key: 'Permissions-Policy',
            value:
              'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
          },
          // CSP completa com nonce vai no proxy.ts; aqui só o piso estático.
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ];
  },
};

export default config;
