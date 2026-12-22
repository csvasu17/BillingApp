import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { APP_NAME } from '@/lib/brand';
import './globals.css';

// Pages set a short title ("Settings"); the tab shows "Settings · <app name>".
export const metadata: Metadata = { title: { default: APP_NAME, template: `%s · ${APP_NAME}` } };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#ffffff' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN">
      <body>{children}</body>
    </html>
  );
}
