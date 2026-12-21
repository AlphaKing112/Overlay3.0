import "../styles/globals.css";
import { ReactNode } from "react";
import { performStartupValidation } from '@/lib/startup';
import { Analytics } from '@vercel/analytics/react';
import type { Metadata, Viewport } from "next";

const GOOGLE_FONTS_URL =
  "https://fonts.googleapis.com/css2?family=Anton&family=Bangers&family=Bebas+Neue&family=Comic+Neue:wght@400;700&family=Courier+Prime:wght@400;700&family=Inter:wght@400;600;800&family=Montserrat:wght@400;500;600;800&family=Orbitron:wght@500;700;800&family=Oswald:wght@400;700&family=Permanent+Marker&family=Poppins:wght@400;600;800&family=Rajdhani:wght@500;600;700&family=Righteous&family=Russo+One&family=Space+Grotesk:wght@500;700&family=Teko:wght@400;600&display=swap";

export const metadata: Metadata = {
  title: "IRL Stream Overlay",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  // Perform startup validation (only in development)
  if (process.env.NODE_ENV === 'development') {
    performStartupValidation();
  }

  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href={GOOGLE_FONTS_URL} />
        <link rel="preconnect" href="https://cdn.jsdelivr.net" />
        <link rel="preconnect" href="https://flagcdn.com" />
        <link rel="preconnect" href="https://api.open-meteo.com" />
      </head>
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}