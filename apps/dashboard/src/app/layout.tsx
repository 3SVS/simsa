import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { I18nProvider } from "@/i18n/I18nProvider";
import { ToastProvider } from "@/components/Toast";
import { AppSidebar } from "@/components/AppSidebar";
import { GlobalDropZone } from "@/components/GlobalDropZone";
import { ClientErrorReporter } from "@/components/ClientErrorReporter";
import { BackspaceNavGuard } from "@/components/BackspaceNavGuard";
import { LanguageToggle } from "@/components/LanguageToggle";
import { BRAND } from "@/lib/brand.mjs";

// A distinctive grotesk (not Inter/system) is the single biggest signal that a UI
// was designed, not AI-defaulted. Geist Sans for text, Geist Mono for code/identifiers.
// Self-hosted (src/fonts, OFL-1.1): the build must not fetch Google Fonts.
const geistSans = localFont({ src: "../fonts/geist-latin-wght-normal.woff2", variable: "--font-geist-sans", weight: "100 900" });
const geistMono = localFont({ src: "../fonts/geist-mono-latin-wght-normal.woff2", variable: "--font-geist-mono", weight: "100 900" });

export const metadata: Metadata = {
  metadataBase: new URL("https://app.trysimsa.com"),
  title: BRAND.metadataTitle,
  description: BRAND.metadataDescription,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        {/* Pretendard variable — Korean-first typography, aligned with the
            marketing landing (Geist covers latin, Pretendard covers 한글 via
            per-glyph font fallback). Dynamic subset, cached CDN. */}
        <link
          rel="stylesheet"
          href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css"
        />
      </head>
      <body className="bg-[#faf8f3] text-gray-900 antialiased">
        <I18nProvider>
          <ToastProvider>
            <GlobalDropZone />
            <BackspaceNavGuard />
            {/* Train K: the floating "Simsa 개선 참여" popup is gone — training consent is an
                inline card on the first completed check result (+ Settings), never an overlay. */}
            {/* G12 — 전역 오류 수집 (fire-and-forget, 화면 영향 0) */}
            <ClientErrorReporter />
            {/* App shell: slim left sidebar (like an AI-platform workspace) + spacious main */}
            <div className="flex min-h-screen">
              <AppSidebar />
              <main className="relative min-w-0 flex-1 pt-12 md:pt-0">
                <div className="absolute right-4 top-3 z-20">
                  <LanguageToggle />
                </div>
                {children}
              </main>
            </div>
          </ToastProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
