// A docs page. The markup is generated from Markdown by prototype/tools/build_docs.py and copied in
// by scripts/sync-site-content.mjs (content/docs-pages.ts): our own static content, never user input.
import "../app/styles/docs.css";
import { DocsEffects } from "./DocsEffects";
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";

export function DocsPage({ html, topSlot }: { html: string; topSlot?: React.ReactNode }) {
  return (
    <div className="docs-page">
      <SiteHeader />
      <main className="docs">
        {topSlot}
        {/* display: contents (docs.css), so the generated nav, article and toc stay items of the .docs grid */}
        <div className="docs__generated" dangerouslySetInnerHTML={{ __html: html }} />
      </main>
      <SiteFooter />
      <DocsEffects />
    </div>
  );
}
