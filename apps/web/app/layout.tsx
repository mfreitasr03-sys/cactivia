import '@fontsource-variable/schibsted-grotesk';
import './globals.css';
import type { ReactNode } from 'react';
import { ThemeProvider } from '../components/app/theme-provider';
import { themeScript } from '../lib/theme';

export const metadata = { title: { default: 'CactivIA', template: '%s · CactivIA' } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // suppressHydrationWarning: o script anti-flash marca data-theme no
    // <html> antes da hidratação, divergindo do HTML do servidor.
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
