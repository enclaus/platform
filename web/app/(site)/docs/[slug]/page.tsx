import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsPage } from "@/components/DocsPage";
import { docsPages } from "@/content/docs-pages";

// Every docs page is known at build time; anything else is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(docsPages).filter((slug) => slug !== "index").map((slug) => ({ slug }));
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
  const page = docsPages[(await params).slug];
  if (!page) notFound();
  return <DocsPage html={page.html} />;
}
