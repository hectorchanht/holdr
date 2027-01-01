import "~/styles/globals.css";
// Astryx sheets MUST stay after the Tailwind sheet (cascade-layer
// order — see src/styles/astryx.css).
import "~/styles/astryx.css";

import { GeistSans } from "geist/font/sans";
import { type Metadata, type Viewport } from "next";

import { DawnStyle } from "~/app/_components/dawn-chrome";
import { Providers } from "~/app/_components/providers";

const SITE_URL = "https://holdr.lol";
const TITLE = "Holdr · diamond hands portfolio";
const DESCRIPTION =
  "A simple self-hosted portfolio tracker: holdings, transactions, and live market prices.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    url: "/",
    siteName: "Holdr",
    title: TITLE,
    description: DESCRIPTION,
    images: [
      {
        url: "/og.png",
        width: 1200,
        height: 630,
        alt: "Holdr — diamond hands portfolio tracker",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/og.png"],
  },
  icons: [
    { rel: "icon", url: "/favicon.png", type: "image/png" },
    { rel: "apple-touch-icon", url: "/apple-touch-icon.png" },
  ],
  manifest: "/manifest.json",
};

export const viewport: Viewport = {
  themeColor: "#09090b",
};

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "Holdr",
  url: SITE_URL,
  applicationCategory: "FinanceApplication",
  operatingSystem: "Web",
  description: DESCRIPTION,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${GeistSans.variable}`} suppressHydrationWarning>
      <head>
        {/* Dawn Lang: fills holdr.locale from ?lang= / dawn-lang before the app reads it */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts -- it has to run before the app reads its language */}
        <script src="https://dawnstudio.app/lib/dawn-lang/v1/dawn-lang.js" data-langs="en,zh-Hant,zh-Hans" data-key="holdr.locale" />
      </head>
      <body className="bg-white dark:bg-zinc-950">
        <DawnStyle />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        {/* Cloudflare Web Analytics */}
        <script
          defer
          src="https://static.cloudflareinsights.com/beacon.min.js"
          data-cf-beacon={'{"token": "1615db00adab4e81899c971b6ab850c4"}'}
        />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
