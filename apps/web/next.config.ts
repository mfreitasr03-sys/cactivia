import type { NextConfig } from 'next';

const config: NextConfig = {
  // Pacotes do workspace exportam TypeScript.
  transpilePackages: ['@retorna/core'],
  poweredByHeader: false,
};

export default config;
