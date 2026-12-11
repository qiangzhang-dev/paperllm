import type { Metadata } from "next";
import localFont from "next/font/local";
import { headers } from "next/headers";
import { PwaSetup } from "@/components/pwa/PwaSetup";
import "./globals.css";

const geistSans = localFont({
  src: "../../node_modules/next/dist/next-devtools/server/font/geist-latin.woff2",
  variable: "--font-geist-sans",
  display: "swap",
});

const geistMono = localFont({
  src: "../../node_modules/next/dist/next-devtools/server/font/geist-mono-latin.woff2",
  variable: "--font-geist-mono",
  display: "swap",
});

export const metadata: Metadata = {
  manifest: "/manifest.webmanifest",
  title: "PaperDesk · 纸间阅读室",
  description: "在本机收藏论文、批注原文和提问。",
  icons: {
    icon: [{ url: "/icon.svg?v=papernook-1", type: "image/svg+xml" }],
    shortcut: "/icon.svg?v=papernook-1",
    apple: "/apple-icon.png?v=papernook-1",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html:
              '(function(){try{var t=localStorage.getItem("papernook:theme");var v=t==="light"||t==="dark"?t:(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");document.documentElement.dataset.theme=v;document.documentElement.style.colorScheme=v}catch(e){}})()',
          }}
        />
      </head>
      <body>
        <PwaSetup />
        {children}
      </body>
    </html>
  );
}
