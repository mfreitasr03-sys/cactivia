import type { MetadataRoute } from 'next';

/**
 * Manifest do produto: "adicionar à tela inicial" no Android/iPhone
 * com nome, ícone e cores da marca, abrindo na raiz (que resolve o
 * destino no servidor). Não é promessa de app offline — sem service
 * worker, continua sendo o site, com cara de app.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'CactivIA',
    short_name: 'CactivIA',
    description: 'Sua próxima venda pode estar parada no seu CRM.',
    lang: 'pt-BR',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#08130f',
    theme_color: '#0b543f',
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/apple-icon', sizes: '180x180', type: 'image/png', purpose: 'any' },
    ],
  };
}
