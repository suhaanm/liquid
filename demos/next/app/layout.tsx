import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { cookies } from 'next/headers';
import Script from 'next/script';
import Sidebar from '@/components/Sidebar';
import TopBar from '@/components/TopBar';
import { currentUser } from '@/lib/store';
import { demoVersion } from '@/lib/version';
import './globals.css';

export const metadata: Metadata = {
  title: { template: '%s · Ops Desk', default: 'Ops Desk' },
  description: 'Ops Desk back-office (Next.js demo)',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = currentUser((await cookies()).get('demo_user')?.value);
  const version = demoVersion();

  return (
    <html lang="en">
      <body className="bg-slate-50 font-sans text-slate-900 antialiased">
        <div className="flex min-h-screen">
          <Sidebar version={version} />
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar user={user} />
            <main className="flex-1 px-8 py-8">
              <div className="mx-auto max-w-7xl">{children}</div>
            </main>
          </div>
        </div>
        <Script src="http://localhost:4400/liquid.js" data-project="next" strategy="afterInteractive" async />
      </body>
    </html>
  );
}
