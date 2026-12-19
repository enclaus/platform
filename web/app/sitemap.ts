// /sitemap.xml: the public site pages and docs pages (not the signed-in app or task pages).
import type { MetadataRoute } from "next";
import { docsPages } from "@/content/docs-pages";
import { SITE_URL } from "@/lib/site";

const SITE_PAGES = ["", "/how-it-works", "/ecosystem", "/submit", "/stats", "/metrics", "/app/scan", "/privacy", "/terms"];

export default function sitemap(): MetadataRoute.Sitemap {
  const docs = Object.keys(docsPages).map((slug) => (slug === "index" ? "/docs" : `/docs/${slug}`));
  return [...SITE_PAGES, ...docs].map((path) => ({ url: `${SITE_URL}${path}` }));
}
