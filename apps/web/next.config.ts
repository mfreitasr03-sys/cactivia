import type { NextConfig } from 'next';

const config: NextConfig = {
  // Pacotes do workspace exportam TypeScript.
  transpilePackages: ['@retorna/core', '@retorna/config', '@retorna/db'],
  poweredByHeader: false,
};

export default config;
