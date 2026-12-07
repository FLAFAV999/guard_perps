import type { Metadata, Viewport } from "next";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";

const plexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex-sans",
  display: "swap",
});

const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "GuardPerp · SOL, BTC and ETH perps with a Guardian airbag (Devnet)",
  description:
    "Trade SOL, BTC and ETH perpetuals on Solana devnet with an optional Guardian that halves leverage at your chosen drawdown instead of letting the position get liquidated.",
  // Icons come from the file conventions: app/favicon.ico (16-64 px) and app/icon.png (64 px)
};

export const viewport: Viewport = {
  themeColor: "#060b0f",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${plexSans.variable} ${plexMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
