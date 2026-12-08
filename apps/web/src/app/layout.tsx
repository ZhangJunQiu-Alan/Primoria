import type { Metadata } from "next";
import localFont from "next/font/local";
import "katex/dist/katex.min.css";
import "mind-elixir/style.css";
import "./fonts/subsets.css";
import "./globals.css";
import { I18nProvider } from "@/lib/i18n/client";
import { getCurrentUiLanguage } from "@/lib/i18n/server";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { NAV_COLLAPSE_BOOTSTRAP_SCRIPT } from "@/lib/nav-collapse";

const geist = localFont({
  src: "./fonts/geist/geist-latin.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--font-geist",
  adjustFontFallback: false,
  fallback: ["Geist Subsets"],
});
const geistMono = localFont({
  src: "./fonts/geist-mono/geist-mono-latin.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--font-geist-mono",
  adjustFontFallback: false,
  fallback: ["Geist Mono Subsets"],
});
const newsreader = localFont({
  src: [
    { path: "./fonts/newsreader/newsreader-latin.woff2", weight: "200 800", style: "normal" },
    { path: "./fonts/newsreader/newsreader-latin-italic.woff2", weight: "200 800", style: "italic" },
  ],
  display: "swap",
  variable: "--font-newsreader",
  adjustFontFallback: false,
  fallback: ["Newsreader Subsets"],
});

const fontVariables = [geist, geistMono, newsreader].map((font) => font.variable).join(" ");

export const metadata: Metadata = {
  title: "Primoria | Adaptive STEM Learning",
  description: "Adaptive STEM learning paths with knowledge graphs, interactive visualization, code, quiz, and Course Tutor.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const language = await getCurrentUiLanguage();
  const dictionary = getDictionary(language);

  return (
    <html lang={language} className={fontVariables} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: NAV_COLLAPSE_BOOTSTRAP_SCRIPT }} />
      </head>
      <body>
        <I18nProvider initialLanguage={language} initialDictionary={dictionary}>{children}</I18nProvider>
      </body>
    </html>
  );
}
