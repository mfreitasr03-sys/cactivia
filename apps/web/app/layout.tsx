import '@fontsource-variable/schibsted-grotesk';
import './globals.css';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { ThemeProvider } from '../components/app/theme-provider';
import { themeScript } from '../lib/theme';

export const metadata = {
  title: { default: 'CactivIA', template: '%s · CactivIA' },
  description: 'Sua próxima venda pode estar parada no seu CRM.',
  // Tela inicial do iPhone: abre como app, com o nome do produto.
  appleWebApp: { capable: true, title: 'CactivIA', statusBarStyle: 'default' as const },
};

/**
 * viewport-fit=cover: sem ele, env(safe-area-inset-bottom) vale 0 no
 * Safari e a navegação inferior encosta no indicador home do iPhone.
 * theme-color acompanha o tema do sistema na barra do navegador
 * (o tema do produto segue sendo escolha do cliente no seletor).
 * Zoom nunca travado.
 */
export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover' as const,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f4f7f5' },
    { media: '(prefers-color-scheme: dark)', color: '#08130f' },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    // suppressHydrationWarning: o script anti-flash marca data-theme no
    // <html> antes da hidratação, divergindo do HTML do servidor.
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
