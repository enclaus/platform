// /docs/token: the generated docs page, plus the contract address from the TOKEN_ADDRESS secret.
// Its own route (not docs/[slug]) because it is rendered per request; every other docs page is static.
import type { Metadata } from "next";
import { CopyTextEffects } from "@/components/CopyTextEffects";
import { DocsPage } from "@/components/DocsPage";
import { docsPages } from "@/content/docs-pages";
import { withDocsToken } from "@/lib/token";

export const dynamic = "force-dynamic";

const page = docsPages.token;

export const metadata: Metadata = {
  title: { absolute: `${page.title} · Enclaus Docs` },
  description: page.description,
  alternates: { types: { "text/markdown": "/docs/token.md" } },
};

export default function DocsTokenPage() {
  return (
    <>
      <DocsPage html={withDocsToken(page.html)} />
      <CopyTextEffects />
    </>
  );
}
