import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Smart Gmail Sender",
  description: "Connect your Gmail account and send emails securely",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
