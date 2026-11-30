import type { Metadata } from "next";
import { DocsPage } from "@/components/DocsPage";
import { docsPages } from "@/content/docs-pages";

const page = docsPages.index;

export const metadata: Metadata = {
  title: { absolute: "Docs · Enclaus" },
  description: page.description,
  alternates: { types: { "text/markdown": "/docs/index.md" } },
};

export default function DocsIndex() {
  return <DocsPage html={page.html} />;
}
