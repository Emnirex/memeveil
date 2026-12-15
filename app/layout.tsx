import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MemeVeil · Private moves, public proof",
  description: "Sealed, verifiable memecoin trade intents on BNB Smart Chain testnet. Commit a hidden buy or sell, reveal later, settle in a fair shuffled batch anyone can audit.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
