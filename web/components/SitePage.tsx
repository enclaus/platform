// Renders a marketing page whose markup comes from the approved prototype (content/site-pages.ts).
// The HTML is our own static content, generated at build time, never user input.
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";

export function SitePage({ html, children }: { html: string; children?: React.ReactNode }) {
  return (
    <>
      <SiteHeader />
      <main dangerouslySetInnerHTML={{ __html: html }} />
      {children}
      <SiteFooter />
    </>
  );
}
