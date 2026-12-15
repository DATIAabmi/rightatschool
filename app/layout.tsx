import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import LayoutShell from "@/components/LayoutShell";
import BackgroundPrefetch from "@/components/BackgroundPrefetch";
import MetabotChat from "@/components/MetabotChat";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Right At School | DATIA ABMxi Dashboard",
  description: "Intelligence Dashboard",
  other: { "darkreader-lock": "true" },
};

const themeInit = `(function(){try{var t=localStorage.getItem('theme');if(t==='dark')document.documentElement.setAttribute('data-theme','dark');}catch(e){}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInit }} />
      </head>
      <body className="min-h-full bg-gray-50">
        <LayoutShell>{children}</LayoutShell>
        <BackgroundPrefetch />
        <MetabotChat />
      </body>
    </html>
  );
}
