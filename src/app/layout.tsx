import { ProductAnalytics } from '@/components/analytics';
import { Footer, Header } from '@/components/shell';
import { brand, isProduction } from '@/lib/config';
import type { Metadata } from 'next';
import type { CSSProperties, ReactNode } from 'react';
import { Suspense } from 'react';
import './globals.css';
// Branding and indexability must be evaluated in the deployed environment.
export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  metadataBase: new URL(brand.url),
  title: { default: `${brand.name} · Find your next direction`, template: `%s | ${brand.name}` },
  description:
    'Discover verified employer opportunities, clear application routes and helpful career resources.',
  robots: { index: isProduction, follow: true },
  icons: { icon: '/icon.svg' },
  applicationName: brand.name,
  openGraph: {
    title: brand.name + ' · Find your next direction',
    description: 'Search jobs, explore remote opportunities and apply with employers.',
    url: brand.url,
    siteName: brand.name,
    type: 'website',
    images: [{ url: '/social-image', width: 1200, height: 630, alt: brand.name + ' job search' }],
  },
  twitter: { card: 'summary_large_image', images: ['/social-image'] },
};
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ '--brand': brand.color } as CSSProperties}>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <Header />
        <main id="main">{children}</main>
        <Footer />
        <Suspense>
          <ProductAnalytics />
        </Suspense>
      </body>
    </html>
  );
}
