// A docs page. The markup is generated from Markdown by prototype/tools/build_docs.py and copied in
// by scripts/sync-site-content.mjs (content/docs-pages.ts): our own static content, never user input.
import "../app/styles/docs.css";
import { DocsEffects } from "./DocsEffects";
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";

export function DocsPage({ html }: { html: string }) {
  return (
    <div className="docs-page">
      <SiteHeader />
      <main className="docs" dangerouslySetInnerHTML={{ __html: html }} />
      <SiteFooter />
      <DocsEffects />
    </div>
  );
}
