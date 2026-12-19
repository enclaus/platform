// Ask for an ecosystem listing: the prototype's hero, then the request form (sign-in required).
import type { Metadata } from "next";
import { EcosystemForm } from "@/components/EcosystemForm";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { submitHero } from "@/content/site-pages";
import { currentWallet } from "@/lib/session";

export const metadata: Metadata = {
  title: "Add your project",
  description: "Add your project to the Enclaus ecosystem page. Every request is checked by hand.",
};
export const dynamic = "force-dynamic";

export default async function SubmitPage() {
  const wallet = await currentWallet();
  return (
    <>
      <SiteHeader />
      <main>
        <div dangerouslySetInnerHTML={{ __html: submitHero }} />
        <div className="frame">
          <section className="section">
            <EcosystemForm signedIn={wallet !== null} />
          </section>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
