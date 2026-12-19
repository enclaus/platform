import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsPage } from "@/components/DocsPage";
import { LiveMetrics } from "@/components/LiveMetrics";
import { docsPages } from "@/content/docs-pages";

// Every docs page is known at build time; anything else is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  // "token" has its own route (docs/token), rendered per request for the contract address.
  return Object.keys(docsPages).filter((slug) => slug !== "index" && slug !== "token").map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const page = docsPages[(await params).slug];
  if (!page) return {};
  return {
    title: { absolute: `${page.title} · Enclaus Docs` },
    description: page.description,
    alternates: { types: { "text/markdown": `/docs/${(await params).slug}.md` } },
  };
}

export default async function DocsSlugPage({ params }: { params: Promise<{ slug: string }> }) {
  const slug = (await params).slug;
  const page = docsPages[slug];
  if (!page) notFound();
  // The verify page shows live numbers from /api/metrics, so they never go stale in the static page.
  return <DocsPage html={page.html} topSlot={slug === "verify" ? <LiveMetrics /> : undefined} />;
}
