import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LowCast — 64 kbps Live Lecture System",
  description:
    "Ultra-low bandwidth synchronized classroom running under a strict 64 kbps total per-student ceiling.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
