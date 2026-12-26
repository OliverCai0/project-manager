import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PaletteMount } from "@/components/palette-mount";
import "./globals.css";

export const metadata: Metadata = {
  title: "Project Manager",
  description: "Agent-orchestrating project management",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen font-sans">
        {children}
        <PaletteMount />
      </body>
    </html>
  );
}
