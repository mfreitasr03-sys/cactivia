import '@fontsource-variable/schibsted-grotesk';
import './globals.css';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { ThemeProvider } from '../components/app/theme-provider';
import { themeScript } from '../lib/theme';

export const metadata = { title: { default: 'CactivIA', template: '%s · CactivIA' } };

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
