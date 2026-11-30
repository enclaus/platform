import type { Metadata } from "next";

export const SITE_URL = "https://enclaus.dev";

export const baseMetadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  icons: { icon: [{ url: "/assets/favicon.svg", type: "image/svg+xml" }, { url: "/assets/favicon-32.png", sizes: "32x32", type: "image/png" }], apple: "/assets/apple-touch-icon.png" },
  openGraph: { images: [{ url: "/assets/og.png?v=3", width: 1200, height: 630 }] },
  twitter: { card: "summary_large_image" },
};
