import '@fontsource-variable/schibsted-grotesk';
import './globals.css';
import type { ReactNode } from 'react';

export const metadata = { title: { default: 'CactivIA', template: '%s · CactivIA' } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>{children}</body>
    </html>
  );
}
